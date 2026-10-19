
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const robot = require("robotjs");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");
const { BOARD } = require("./config");
// ---------- CONFIGURATION ----------

const DIR = __dirname;
const CROP_FILE = path.join(DIR, "sudoku-crop.png");
const CONTRAST_FILE = path.join(DIR, "sudoku-contrast.png");
const CLEAN_FILE = path.join(DIR, "sudoku-clean.png");



const DRY_RUN = false;

const CELL_DELAY_MS = 100;
const CLICK_TO_TYPE_DELAY_MS = 100;
const KEY_PRESS_DELAY_MS = 80;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ----------------------------------

async function captureBoard() {
    const screen = await screenshot({ format: "png" });

    await sharp(screen)
        .extract({
            left: BOARD.left,
            top: BOARD.top,
            width: BOARD.width,
            height: BOARD.height
        })
        .png()
        .toFile(CROP_FILE);

    console.log("Saved cropped screenshot:", CROP_FILE);
}

async function createDiagnosticImage() {
    await sharp(CROP_FILE)
        .greyscale()
        .normalize()
        .linear(3, -180)
        .png()
        .toFile(CONTRAST_FILE);

    console.log("Saved contrast image:", CONTRAST_FILE);
}

async function scanBoard(page) {
    const imageBase64 = fs.readFileSync(CROP_FILE).toString("base64");

    const result = await page.evaluate(async ({ imageBase64 }) => {
        const binary = atob(imageBase64);
        const bytes = new Uint8Array(binary.length);

        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }

        const form = new FormData();

        form.append(
            "image",
            new Blob([bytes], { type: "image/png" }),
            "sudoku.png"
        );

        const response = await fetch("/irregularsudoku/9/scan", {
            method: "POST",
            body: form
        });

        const text = await response.text();

        if (!response.ok) {
            throw new Error(
                `Scan failed: HTTP ${response.status}: ${text}`
            );
        }

        try {
            return JSON.parse(text);
        } catch {
            throw new Error(`Scan returned non-JSON data: ${text}`);
        }
    }, { imageBase64 });

    if (!Array.isArray(result.grid) || result.grid.length !== 81) {
        throw new Error(
            "Unexpected scan response: " + JSON.stringify(result)
        );
    }

    console.log("Scan confidence:", result.confidence);
    console.log("Scanned grid:", result.grid);

    return result.grid.map(value => {
        const digit = String(value).trim();

        if (digit === "" || digit === "0") return 0;

        const number = Number(digit);

        if (!Number.isInteger(number) || number < 1 || number > 9) {
            throw new Error(`Invalid scanned digit: ${digit}`);
        }

        return number;
    });
}

// ---------- IMAGE CLEANUP ----------

async function removeDigitsFromContrast() {
    const { data, info } = await sharp(CONTRAST_FILE)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const total = width * height;

    const black = new Uint8Array(total);

    for (let i = 0; i < total; i++) {
        black[i] = data[i] < 100 ? 1 : 0;
    }

    const visited = new Uint8Array(total);
    const cleaned = Buffer.alloc(total, 255);
    const queue = new Int32Array(total);

    let components = 0;
    let kept = 0;
    let removed = 0;

    for (let start = 0; start < total; start++) {
        if (!black[start] || visited[start]) continue;

        components++;

        let head = 0;
        let tail = 0;

        queue[tail++] = start;
        visited[start] = 1;

        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;

        while (head < tail) {
            const index = queue[head++];
            const x = index % width;
            const y = Math.floor(index / width);

            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);

            const neighbors = [
                x > 0 ? index - 1 : -1,
                x + 1 < width ? index + 1 : -1,
                y > 0 ? index - width : -1,
                y + 1 < height ? index + width : -1
            ];

            for (const next of neighbors) {
                if (
                    next !== -1 &&
                    black[next] &&
                    !visited[next]
                ) {
                    visited[next] = 1;
                    queue[tail++] = next;
                }
            }
        }

        const boxWidth = maxX - minX + 1;
        const boxHeight = maxY - minY + 1;

        const looksLikeLine =
            boxWidth >= width * 0.35 ||
            boxHeight >= height * 0.35;

        if (looksLikeLine) {
            for (let i = 0; i < tail; i++) {
                cleaned[queue[i]] = 0;
            }

            kept++;
        } else {
            removed++;
        }
    }

    await sharp(cleaned, {
        raw: { width, height, channels: 1 }
    })
        .png()
        .toFile(CLEAN_FILE);

    console.log("Connected components:", components);
    console.log("Kept components:", kept);
    console.log("Removed components:", removed);
    console.log("Saved cleaned image:", CLEAN_FILE);
}

// ---------- IRREGULAR REGION DETECTION ----------

async function detectIrregularMask() {
    const { data, info } = await sharp(CLEAN_FILE)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    const DARK = 100;

    function isDark(x, y) {
        x = Math.round(x);
        y = Math.round(y);

        if (x < 0 || x >= width || y < 0 || y >= height) {
            return false;
        }

        return data[y * width + x] < DARK;
    }

    const colCounts = new Int32Array(width);
    const rowCounts = new Int32Array(height);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (isDark(x, y)) {
                colCounts[x]++;
                rowCounts[y]++;
            }
        }
    }

    const minColCount = height * 0.25;
    const minRowCount = width * 0.25;

    let left = colCounts.findIndex(n => n >= minColCount);
    let right = width - 1;

    while (right >= 0 && colCounts[right] < minColCount) right--;

    let top = rowCounts.findIndex(n => n >= minRowCount);
    let bottom = height - 1;

    while (bottom >= 0 && rowCounts[bottom] < minRowCount) bottom--;

    if (left < 0 || top < 0 || right <= left || bottom <= top) {
        throw new Error("Could not find the Sudoku grid bounds.");
    }

    const cellW = (right - left) / 9;
    const cellH = (bottom - top) / 9;

    console.log("Grid bounds:", { left, top, right, bottom });
    console.log("Cell size:", cellW.toFixed(2), cellH.toFixed(2));

    function verticalThickness(boundary, row) {
        const x0 = left + boundary * cellW;
        const y0 = top + (row + 0.5) * cellH;

        let best = 0;

        for (let shift = -4; shift <= 4; shift++) {
            let run = 0;

            for (let dx = -12; dx <= 12; dx++) {
                if (isDark(x0 + shift + dx, y0)) {
                    run++;
                } else if (run > 0) {
                    break;
                }
            }

            best = Math.max(best, run);
        }

        return best;
    }

    function horizontalThickness(row, col) {
        const y0 = top + row * cellH;
        const x0 = left + (col + 0.5) * cellW;

        let best = 0;

        for (let shift = -4; shift <= 4; shift++) {
            let run = 0;

            for (let dy = -12; dy <= 12; dy++) {
                if (isDark(x0, y0 + shift + dy)) {
                    run++;
                } else if (run > 0) {
                    break;
                }
            }

            best = Math.max(best, run);
        }

        return best;
    }

    const vertical = Array.from({ length: 8 }, (_, b) =>
        Array.from({ length: 9 }, (_, r) =>
            verticalThickness(b + 1, r)
        )
    );

    const horizontal = Array.from({ length: 8 }, (_, b) =>
        Array.from({ length: 9 }, (_, c) =>
            horizontalThickness(b + 1, c)
        )
    );

    console.log("Vertical line thickness:", vertical);
    console.log("Horizontal line thickness:", horizontal);

    const measurements = [...vertical.flat(), ...horizontal.flat()]
        .filter(n => n > 0)
        .sort((a, b) => a - b);

    if (!measurements.length) {
        throw new Error("No grid lines detected in sudoku-clean.png.");
    }

    const ordinaryThickness =
        measurements[Math.floor(measurements.length * 0.5)];

    const wallThreshold = ordinaryThickness;

    console.log({ ordinaryThickness, wallThreshold });

    const parent = Array.from({ length: 81 }, (_, i) => i);

    function find(x) {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }

        return x;
    }

    function union(a, b) {
        a = find(a);
        b = find(b);

        if (a !== b) parent[b] = a;
    }

    for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) {
            const i = r * 9 + c;

            if (c < 8 && vertical[c][r] < wallThreshold) {
                union(i, i + 1);
            }

            if (r < 8 && horizontal[r][c] < wallThreshold) {
                union(i, i + 9);
            }
        }
    }

    const ids = new Map();

    const mask = Array.from({ length: 81 }, (_, i) => {
        const root = find(i);

        if (!ids.has(root)) ids.set(root, ids.size + 1);

        return ids.get(root);
    });

    const sizes = {};

    for (const id of mask) {
        sizes[id] = (sizes[id] || 0) + 1;
    }

    console.log("Detected regions:", ids.size);
    console.log("Region sizes:", sizes);
    console.log("Mask:", JSON.stringify(mask));

    if (
        ids.size !== 9 ||
        Object.values(sizes).length !== 9 ||
        Object.values(sizes).some(size => size !== 9)
    ) {
        throw new Error(
            "Detected mask is invalid. Tune the region-wall threshold."
        );
    }

    return mask;
}

// ---------- WEBSITE SOLVER ----------

async function applyMaskAndSolve(page, original, mask) {
    const cells = page.locator("#grid input[data-mask]");

    await cells.first().waitFor();

    const count = await cells.count();

    if (count !== 81 || mask.length !== 81 || original.length !== 81) {
        throw new Error(
            `Expected 81 cells, clues, and mask entries; found ${count} cells.`
        );
    }

    // First update the clues, then apply the region IDs.
    // Native value setters and events accommodate common input handlers.
    await cells.evaluateAll((inputs, args) => {
        const { original, mask } = args;

        inputs.forEach((input, index) => {
            const digit = original[index] === 0
                ? ""
                : String(original[index]);

            const valueSetter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value"
            ).set;

            valueSetter.call(input, digit);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));

            const region = String(mask[index]);

            input.dataset.mask = region;

            for (const className of [...input.classList]) {
                if (/^color-\d+$/.test(className)) {
                    input.classList.remove(className);
                }
            }

            input.classList.add(`color-${region}`);
        });
    }, { original, mask });

    console.log("Applied scanned clues and generated region mask.");

    // Verify the DOM changes stuck before requesting a solve.
    const before = await cells.evaluateAll(inputs =>
        inputs.map(input => input.value.trim())
    );

    const actualClues = before.map(value => {
        if (value === "") return 0;
        const n = Number(value);
        return Number.isInteger(n) && n >= 1 && n <= 9 ? n : -1;
    });

    if (actualClues.some((value, index) => value !== original[index])) {
        throw new Error(
            "The website did not retain the scanned clues. " +
            "Cannot safely click Solve."
        );
    }

    const actualMask = await cells.evaluateAll(inputs =>
        inputs.map(input => Number(input.dataset.mask))
    );

    if (actualMask.some((value, index) => value !== mask[index])) {
        throw new Error("The website did not retain the region mask.");
    }

    // Wait for the website to process its solve action.
    await page.locator("#solveButton").click();
    console.log("Clicked Solve.");

    // The website may solve synchronously or after an asynchronous update.
    await page.waitForTimeout(1000);

    // Read the actual board back from the page.
    // If the website displays the solution in the same inputs, this captures it.
    const solvedValues = await cells.evaluateAll(inputs =>
        inputs.map(input => input.value.trim())
    );

    const solution = solvedValues.map((value, index) => {
        if (!value) return 0;

        const n = Number(value);

        if (!Number.isInteger(n) || n < 1 || n > 9) {
            throw new Error(
                `Invalid solved value "${value}" in cell ${index + 1}.`
            );
        }

        return n;
    });

    if (solution.some(value => value === 0)) {
        throw new Error(
            "The website's Solve button did not fill every cell. " +
            "The site may require its internal mask state to be updated, " +
            "rather than only changing data-mask attributes."
        );
    }

    return solution;
}

// ---------- LOCAL SOLVER / VALIDATION ----------

function getCandidates(board, index, mask) {
    const row = Math.floor(index / 9);
    const col = index % 9;
    const used = new Set();

    for (let i = 0; i < 9; i++) {
        used.add(board[row * 9 + i]);
        used.add(board[i * 9 + col]);
    }

    for (let i = 0; i < 81; i++) {
        if (i !== index && mask[i] === mask[index]) {
            used.add(board[i]);
        }
    }

    const candidates = [];

    for (let n = 1; n <= 9; n++) {
        if (!used.has(n)) candidates.push(n);
    }

    return candidates;
}

function solve(board, mask) {
    let bestIndex = -1;
    let bestCandidates = null;

    for (let i = 0; i < 81; i++) {
        if (board[i] !== 0) continue;

        const candidates = getCandidates(board, i, mask);

        if (candidates.length === 0) return false;

        if (
            bestCandidates === null ||
            candidates.length < bestCandidates.length
        ) {
            bestIndex = i;
            bestCandidates = candidates;
        }

        if (candidates.length === 1) break;
    }

    if (bestIndex === -1) return true;

    for (const digit of bestCandidates) {
        board[bestIndex] = digit;

        if (solve(board, mask)) return true;
    }

    board[bestIndex] = 0;
    return false;
}

function validateSolution(original, solution, mask) {
    if (solution.length !== 81 || solution.some(n => n < 1 || n > 9)) {
        throw new Error("Solution is incomplete or contains invalid digits.");
    }

    // Preserve every original clue.
    for (let i = 0; i < 81; i++) {
        if (original[i] !== 0 && solution[i] !== original[i]) {
            throw new Error(`Solution changed original clue at cell ${i + 1}.`);
        }
    }

    // Validate rows, columns, and irregular regions.
    for (let i = 0; i < 9; i++) {
        const row = solution.slice(i * 9, i * 9 + 9);
        const col = Array.from({ length: 9 }, (_, r) => solution[r * 9 + i]);

        if (new Set(row).size !== 9) {
            throw new Error(`Solution has a duplicate in row ${i + 1}.`);
        }

        if (new Set(col).size !== 9) {
            throw new Error(`Solution has a duplicate in column ${i + 1}.`);
        }

        const region = solution.filter((_, index) => mask[index] === i + 1);

        if (region.length !== 9 || new Set(region).size !== 9) {
            // Region IDs are assigned by discovery order, so check all
            // actual region IDs below instead of assuming a particular ID.
        }
    }

    for (const regionId of new Set(mask)) {
        const region = solution.filter((_, index) => mask[index] === regionId);

        if (region.length !== 9 || new Set(region).size !== 9) {
            throw new Error(`Solution has a duplicate in region ${regionId}.`);
        }
    }
}

// ---------- TYPE SOLUTION INTO GAME ----------

async function enterSolution(original, solution, mode = "") {
    const cellWidth = BOARD.width / 9;
    const cellHeight = BOARD.height / 9;

    let entered = 0;

    if (!DRY_RUN) {
        robot.moveMouse(
            Math.round(BOARD.left + BOARD.width / 2),
            Math.round(BOARD.top + BOARD.height / 2)
        );

        robot.mouseClick();

        console.log("Focused game window. Starting shortly...");
        await sleep(1500);
    }

    for (let i = 0; i < 81; i++) {
        const row = Math.floor(i / 9);
        const col = i % 9;

        if (mode === "v" && col >= 4) continue;
        if (mode === "h" && row >= 4) continue;
        if (original[i] !== 0) continue;

        const x = Math.round(
            BOARD.left + col * cellWidth + cellWidth / 2
        );

        const y = Math.round(
            BOARD.top + row * cellHeight + cellHeight / 2
        );

        console.log(
            `Cell (${row + 1}, ${col + 1}) -> ${solution[i]} at (${x}, ${y})`
        );

        if (!DRY_RUN) {
            robot.moveMouse(x, y);
            robot.mouseClick();

            await sleep(CLICK_TO_TYPE_DELAY_MS);

            robot.keyToggle(String(solution[i]), "down");
            await sleep(KEY_PRESS_DELAY_MS);
            robot.keyToggle(String(solution[i]), "up");

            await sleep(CELL_DELAY_MS);
        }

        entered++;
    }

    console.log(
        DRY_RUN
            ? `Dry run complete. ${entered} cells would be filled.`
            : `Finished entering ${entered} digits.`
    );
}

// ---------- MAIN ----------

async function main() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let mode;

    try {
        mode = await new Promise(resolve => {
            rl.question(
                "Solve area? [Enter = all, v = first 4 columns, h = first 4 rows]: ",
                answer => resolve(answer.trim().toLowerCase())
            );
        });
    } finally {
        rl.close();
    }

    if (!["", "v", "h"].includes(mode)) {
        throw new Error("Invalid option. Use v, h, or press Enter.");
    }

    console.log(
        mode === "v" ? "Mode: first 4 columns" :
            mode === "h" ? "Mode: first 4 rows" :
                "Mode: entire board"
    );

    // Capture the actual game before opening Chrome.
    await captureBoard();
    await createDiagnosticImage();
    await removeDigitsFromContrast();

    const original = [];
    let solution;

    const browser = await chromium.launch({
        headless: false,
        channel: "chrome"
    });

    try {
        const context = await browser.newContext({
            ignoreHTTPSErrors: true
        });

        const page = await context.newPage();

        await page.goto(
            "https://sudokuspoiler.com/irregularsudoku/9",
            { waitUntil: "domcontentloaded" }
        );

        // Upload the screenshot to the website.
        const [fileChooser] = await Promise.all([
            page.waitForEvent("filechooser"),
            page.locator("#uploadBtn").click()
        ]);

        await fileChooser.setFiles(CROP_FILE);
        await page.waitForTimeout(1500);

        const scanned = await scanBoard(page);
        original.push(...scanned);

        const mask = await detectIrregularMask();

        // Click the site's Solve button and read the solution from its grid.
        const websiteSolution = await applyMaskAndSolve(page, original, mask);

        // Validate independently using the existing local solver.
        const localSolution = [...original];

        if (!solve(localSolution, mask)) {
            throw new Error(
                "Local solver found no solution. Check the scanned clues and mask."
            );
        }

        validateSolution(original, localSolution, mask);

        // Use the website solution only if it agrees with the verified solution.
        if (websiteSolution.some((value, index) => value !== localSolution[index])) {
            throw new Error(
                "The website solution differs from the locally validated solution. " +
                "Nothing will be typed into the game."
            );
        }

        solution = websiteSolution;

        console.log("\nVerified solved grid:");

        for (let row = 0; row < 9; row++) {
            console.log(solution.slice(row * 9, row * 9 + 9).join(" "));
        }
    } finally {
        await browser.close();
    }

    console.log("\nBrowser closed. Preparing to enter the solution...");
    await sleep(1500);

    await enterSolution(original, solution, mode);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
