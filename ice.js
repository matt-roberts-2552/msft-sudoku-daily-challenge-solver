
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const robot = require("robotjs");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const { BOARD } = require("./config");
// ---------- CONFIGURATION ----------

const DIR = __dirname;

const CROP_FILE = path.join(DIR, "sudoku-crop.png");
const CONTRAST_FILE = path.join(DIR, "sudoku-contrast.png");


const DRY_RUN = false;

// Maximum number of ice-breaking moves to recommend/enter.
// Change this to the actual limit in your game.
const MAX_MOVES = 30;

// Set false to inspect the plan without entering any numbers.
const AUTO_ENTER_MOVES = true;

const CELL_DELAY_MS = 700;
const CLICK_TO_TYPE_DELAY_MS = 100;
const KEY_PRESS_DELAY_MS = 80;

const SUDOKU_URL = "https://sudokuspoiler.com/sudoku/9";

// Image contrast used ONLY for digit recognition.
// Ice detection always uses the original color screenshot.
const CONTRAST_MULTIPLIER = 4;
const CONTRAST_OFFSET = -100;

// Initial heuristic for detecting blue/cyan ice.
// Tune these if your game's ice uses different colors.
const ICE_MIN_BLUE = 85;
const ICE_BLUE_RED_RATIO = 1.15;
const ICE_GREEN_RED_RATIO = 1.03;
const ICE_MIN_PIXEL_FRACTION = 0.3;

// Assumed health:
// bright/intact = 3 hits remaining
// medium/cracked = 2 hits remaining
// dark/heavily cracked = 1 hit remaining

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

    console.log("Saved original color screenshot:", CROP_FILE);
}

async function createContrastImage() {
    await sharp(CROP_FILE)
        .greyscale()
        .normalize()
        .linear(CONTRAST_MULTIPLIER, CONTRAST_OFFSET)
        .png()
        .toFile(CONTRAST_FILE);

    console.log("Saved high-contrast scan image:", CONTRAST_FILE);
}

// ---------- DIGIT SCANNING ----------

async function scanBoard(page) {
    const imageBase64 = fs.readFileSync(CONTRAST_FILE).toString("base64");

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

        const response = await fetch("/sudoku/9/scan", {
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

    return result.grid.map((value, index) => {
        const digit = String(value).trim();

        if (digit === "" || digit === "0" || /^[Oo]$/.test(digit)) {
            return 0;
        }

        const number = Number(digit);

        if (!Number.isInteger(number) || number < 1 || number > 9) {
            throw new Error(
                `Invalid scanned digit "${digit}" at cell ${index + 1}`
            );
        }

        return number;
    });
}

// ---------- SUDOKU SOLVER ----------

function getCandidates(board, index) {
    const row = Math.floor(index / 9);
    const col = index % 9;
    const used = new Set();

    for (let i = 0; i < 9; i++) {
        used.add(board[row * 9 + i]);
        used.add(board[i * 9 + col]);
    }

    const boxRow = Math.floor(row / 3) * 3;
    const boxCol = Math.floor(col / 3) * 3;

    for (let r = boxRow; r < boxRow + 3; r++) {
        for (let c = boxCol; c < boxCol + 3; c++) {
            used.add(board[r * 9 + c]);
        }
    }

    const candidates = [];

    for (let n = 1; n <= 9; n++) {
        if (!used.has(n)) candidates.push(n);
    }

    return candidates;
}

function solve(board) {
    let bestIndex = -1;
    let bestCandidates = null;

    for (let i = 0; i < 81; i++) {
        if (board[i] !== 0) continue;

        const candidates = getCandidates(board, i);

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

        if (solve(board)) return true;
    }

    board[bestIndex] = 0;
    return false;
}

function validateGivens(board) {
    for (let i = 0; i < 81; i++) {
        const value = board[i];

        if (!Number.isInteger(value) || value < 0 || value > 9) {
            throw new Error(`Invalid digit at cell ${i + 1}: ${value}`);
        }

        if (value === 0) continue;

        board[i] = 0;
        const valid = getCandidates(board, i).includes(value);
        board[i] = value;

        if (!valid) {
            throw new Error(
                `Contradictory scanned digit ${value} at row ` +
                `${Math.floor(i / 9) + 1}, column ${(i % 9) + 1}`
            );
        }
    }
}

// ---------- ICE DETECTION ----------

function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;

    let h = 0;
    let s = 0;
    const l = (max + min) / 2;

    if (delta !== 0) {
        s = delta / (1 - Math.abs(2 * l - 1));

        switch (max) {
            case r:
                h = 60 * (((g - b) / delta) % 6);
                break;
            case g:
                h = 60 * ((b - r) / delta + 2);
                break;
            default:
                h = 60 * ((r - g) / delta + 4);
                break;
        }
    }

    if (h < 0) h += 360;

    return { h, s, l };
}


function isDarkBlue(r, g, b) {
    return (
        b < 150 &&
        b > r * 1.15 &&
        b >= g * 0.75 &&
        r < 100
    );
}

async function detectBoardBounds() {
    const { data, info } = await sharp(CROP_FILE)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;

    const rowCounts = new Array(height).fill(0);
    const colCounts = new Array(width).fill(0);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * channels;

            if (
                isDarkBlue(
                    data[offset],
                    data[offset + 1],
                    data[offset + 2]
                )
            ) {
                rowCounts[y]++;
                colCounts[x]++;
            }
        }
    }

    // A major border should span a substantial portion of the board.
    // Relative thresholds allow for uneven screenshot margins.
    const rowThreshold = Math.max(...rowCounts) * 0.65;
    const colThreshold = Math.max(...colCounts) * 0.65;

    function findBands(counts, threshold) {
        const bands = [];
        let start = -1;

        for (let i = 0; i <= counts.length; i++) {
            const qualifies = i < counts.length && counts[i] >= threshold;

            if (qualifies && start === -1) {
                start = i;
            } else if (!qualifies && start !== -1) {
                bands.push({
                    start,
                    end: i - 1,
                    center: (start + i - 1) / 2,
                    strength: Math.max(...counts.slice(start, i))
                });
                start = -1;
            }
        }

        return bands;
    }

    const horizontalBands = findBands(rowCounts, rowThreshold);
    const verticalBands = findBands(colCounts, colThreshold);

    console.log("Horizontal dark-blue bands:", horizontalBands);
    console.log("Vertical dark-blue bands:", verticalBands);

    if (horizontalBands.length < 4 || verticalBands.length < 4) {
        throw new Error(
            "Could not identify the four major board borders in each " +
            "direction. Check isDarkBlue() and the screenshot crop."
        );
    }

    // The outer border and the two 3x3 separators should produce
    // four major bands: outer edge, separator, separator, outer edge.
    const horizontal = horizontalBands.slice(0, 1).concat(
        horizontalBands.slice(-3, -1),
        horizontalBands.slice(-1)
    );

    const vertical = verticalBands.slice(0, 1).concat(
        verticalBands.slice(-3, -1),
        verticalBands.slice(-1)
    );

    if (horizontal.length !== 4 || vertical.length !== 4) {
        throw new Error("Unexpected major-border detection result.");
    }

    const yLines = horizontal.map(band => band.center);
    const xLines = vertical.map(band => band.center);

    // Calculate nine equal cell centers between each pair of major
    // lines, compensating for the wider 3x3 separators.
    const xCenters = [];
    const yCenters = [];

    for (let group = 0; group < 3; group++) {
        for (let cell = 0; cell < 3; cell++) {
            xCenters.push(
                xLines[group] +
                (xLines[group + 1] - xLines[group]) * (cell + 0.5) / 3
            );

            yCenters.push(
                yLines[group] +
                (yLines[group + 1] - yLines[group]) * (cell + 0.5) / 3
            );
        }
    }

    const bounds = {
        left: xLines[0],
        right: xLines[3],
        top: yLines[0],
        bottom: yLines[3],
        xCenters,
        yCenters,
        xLines,
        yLines
    };

    console.log("Detected board bounds:", {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom
    });

    return bounds;
}

function isIceColor(r, g, b) {
    const { h, s } = rgbToHsl(r, g, b);

    return (
        h >= 175 &&
        h <= 225 &&
        s >= 0.18 &&
        b >= 130 &&
        b - r >= 18 &&
        b >= g * 0.90
    );
}


async function detectIce(bounds) {
    const { data, info } = await sharp(CROP_FILE)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;

    if (channels < 3) {
        throw new Error("Expected an RGB screenshot.");
    }

    const cellWidth = width / 9;
    const cellHeight = height / 9;
    const ice = [];

    for (let row = 0; row < 9; row++) {
        for (let col = 0; col < 9; col++) {
            // Ignore borders and sample the interior of each cell.
            // Sample only the central 50% of each cell.
            // Sample the entire cell for ice detection.
            const colLeft = col === 0
                ? bounds.left
                : (bounds.xCenters[col - 1] + bounds.xCenters[col]) / 2;

            const colRight = col === 8
                ? bounds.right
                : (bounds.xCenters[col] + bounds.xCenters[col + 1]) / 2;

            const rowTop = row === 0
                ? bounds.top
                : (bounds.yCenters[row - 1] + bounds.yCenters[row]) / 2;

            const rowBottom = row === 8
                ? bounds.bottom
                : (bounds.yCenters[row] + bounds.yCenters[row + 1]) / 2;

            const xStart = Math.floor(colLeft);
            const xEnd = Math.ceil(colRight);
            const yStart = Math.floor(rowTop);
            const yEnd = Math.ceil(rowBottom);

            let sampleCount = 0;
            let iceColorCount = 0;
            let luminanceSum = 0;
            let darkPixelCount = 0;

            for (let y = yStart; y < yEnd; y += 2) {
                for (let x = xStart; x < xEnd; x += 2) {
                    const offset = (y * width + x) * channels;

                    const r = data[offset];
                    const g = data[offset + 1];
                    const b = data[offset + 2];

                    const luminance =
                        b;

                    sampleCount++;
                    luminanceSum += luminance;

                    if (luminance < 90) darkPixelCount++;

                    if (isIceColor(r, g, b)) {
                        iceColorCount++;
                    }
                }
            }

            const iceFraction = iceColorCount / Math.max(sampleCount, 1);

            if (iceFraction < ICE_MIN_PIXEL_FRACTION) {
                continue;
            }

            // Darkness is measured across the whole cell interior.
            // This captures dark cracks as well as the ice surface.
            const meanLuminance = luminanceSum / Math.max(sampleCount, 1);
            const darkFraction = darkPixelCount / Math.max(sampleCount, 1);

            ice.push({
                index: row * 9 + col,
                row,
                col,
                meanLuminance,
                darkFraction,
                iceFraction,
                health: null
            });
        }
    }

    if (ice.length === 0) {
        console.log(
            "No ice detected. You may need to tune the ice color thresholds."
        );
        return ice;
    }

    // Relative brightness classification:
    // brighter detected ice -> 3 HP
    // middle brightness -> 2 HP
    // darker detected ice -> 1 HP
    //
    // This is an initial heuristic. It assumes cracks darken the tile.
    const brightness = ice
        .map(block => block.meanLuminance)
        .sort((a, b) => a - b);

    const percentile = p =>
        brightness[Math.min(
            brightness.length - 1,
            Math.floor((brightness.length - 1) * p)
        )];

    const lowCut = percentile(1 / 3);
    const highCut = percentile(2 / 3);

    const ICE_HP_1_MAX_BRIGHTNESS = 231;
    const ICE_HP_2_MAX_BRIGHTNESS = 232;

    // Static thresholds based on the current screenshot measurements.



    for (const block of ice) {
        // console.log(block.meanLuminance);
        // if (block.meanLuminance <= ICE_HP_1_MAX_BRIGHTNESS) {
        //     block.health = 1;
        // } else if (block.meanLuminance <= ICE_HP_2_MAX_BRIGHTNESS) {
        //     block.health = 2;
        // } else {
        block.health = 4;
        // }
    }

    console.log("\nDetected ice blocks:");

    for (const block of ice) {
        console.log(
            `R${block.row + 1}C${block.col + 1}: ` +
            `${block.health} HP, ` +
            `brightness=${block.meanLuminance.toFixed(1)}, ` +
            `dark=${(block.darkFraction * 100).toFixed(1)}%, ` +
            `ice pixels=${(block.iceFraction * 100).toFixed(1)}%`
        );
    }

    console.log(
        `Detected ${ice.length} ice blocks. ` +
        `Brightness cutoffs: ${lowCut.toFixed(1)}, ${highCut.toFixed(1)}`
    );

    return ice;
}

// ---------- MOVE OPTIMIZATION ----------

function getAffectedIce(moveIndex, ice, healthByIndex) {
    const row = Math.floor(moveIndex / 9);
    const col = moveIndex % 9;
    const affected = [];

    for (const block of ice) {
        if ((block.row === row || block.col === col) &&
            healthByIndex[block.index] > 0) {
            affected.push(block);
        }
    }

    return affected;
}

function planIceMoves(original, solution, ice, maxMoves) {
    const healthByIndex = new Array(81).fill(0);

    for (const block of ice) {
        healthByIndex[block.index] = block.health;
    }

    // Only empty cells can be filled. Their correct values come from
    // the solved Sudoku board, so every proposed move is a valid digit.
    const remainingMoves = [];

    for (let index = 0; index < 81; index++) {
        if (original[index] !== 0) continue;

        remainingMoves.push({
            index,
            digit: solution[index]
        });
    }

    const plan = [];

    for (let moveNumber = 0; moveNumber < maxMoves; moveNumber++) {
        let bestMove = null;
        let bestScore = -Infinity;

        for (const move of remainingMoves) {
            const affected = getAffectedIce(
                move.index,
                ice,
                healthByIndex
            );

            let damage = 0;
            let destroyed = 0;

            for (const block of affected) {
                damage++;

                if (healthByIndex[block.index] === 1) {
                    destroyed++;
                }
            }

            // Prefer moves that destroy ice immediately, then moves
            // that hit the greatest number of remaining ice blocks.
            const score = destroyed * 100 + damage;

            if (score > bestScore) {
                bestScore = score;
                bestMove = {
                    ...move,
                    row: Math.floor(move.index / 9),
                    col: move.index % 9,
                    damage,
                    destroyed,
                    affected: affected.map(block => block.index)
                };
            }
        }

        if (!bestMove || bestScore <= 0) break;

        // Simulate the chosen move so the next recommendation adapts
        // to the ice already damaged by earlier moves.
        for (const index of bestMove.affected) {
            healthByIndex[index] = Math.max(0, healthByIndex[index] - 1);
        }

        const chosenIndex = remainingMoves.findIndex(
            move => move.index === bestMove.index
        );

        remainingMoves.splice(chosenIndex, 1);
        plan.push(bestMove);
    }

    return { plan, healthByIndex };
}

// ---------- ENTER SELECTED MOVES ----------

async function enterMoves(moves, original, ice) {
    if (!moves.length) {
        console.log("No useful ice-breaking moves were found.");
        return;
    }

    // Cells covered by ice are never valid click targets.
    const blocked = new Set(ice.map(block => block.index));

    // Track cells already filled during this run.
    const filled = new Set();

    if (!DRY_RUN && AUTO_ENTER_MOVES) {
        robot.moveMouse(
            Math.round(BOARD.left + BOARD.width / 2),
            Math.round(BOARD.top + BOARD.height / 2)
        );
        robot.mouseClick();

        console.log("Focus the game window. Starting in 3 seconds...");
        await sleep(3000);
    }

    let entered = 0;

    for (const move of moves) {
        // Never type into a cell that was originally covered in ice.
        // It must be explicitly cleared and re-detected before it
        // can be considered as a target.
        if (blocked.has(move.index)) {
            console.log(
                `Skipping R${move.row + 1}C${move.col + 1}: ` +
                "cell is covered by ice."
            );
            continue;
        }

        if (original[move.index] !== 0 || filled.has(move.index)) {
            continue;
        }

        const x = Math.round(
            BOARD.left +
            move.col * (BOARD.width / 9) +
            BOARD.width / 18
        );

        const y = Math.round(
            BOARD.top +
            move.row * (BOARD.height / 9) +
            BOARD.height / 18
        );

        console.log(
            `Move ${entered + 1}: place ${move.digit} at ` +
            `R${move.row + 1}C${move.col + 1}`
        );

        if (!DRY_RUN && AUTO_ENTER_MOVES) {
            robot.moveMouse(x, y);
            robot.mouseClick();

            await sleep(CLICK_TO_TYPE_DELAY_MS);

            robot.keyToggle(String(move.digit), "down");
            await sleep(KEY_PRESS_DELAY_MS);
            robot.keyToggle(String(move.digit), "up");

            await sleep(CELL_DELAY_MS);
        }

        filled.add(move.index);
        entered++;
    }

    console.log(`Entered ${entered} digits.`);
}

// ---------- MAIN ----------

async function main() {
    // Capture the original colored board before opening Chrome.
    await captureBoard();

    // Build a separate grayscale/contrast image for digit scanning.
    await createContrastImage();

    // Detect ice from the original color image.
    const bounds = await detectBoardBounds();
    const ice = await detectIce(bounds);

    if (ice.length === 0) {
        throw new Error("No ice blocks detected.");
    }



    if (ice.length === 0) {
        throw new Error(
            "No ice blocks detected. Adjust isIceColor() and " +
            "ICE_MIN_PIXEL_FRACTION for your game's colors."
        );
    }

    let original;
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

        await page.goto(SUDOKU_URL, {
            waitUntil: "domcontentloaded"
        });

        // Use the site's file upload UI, then scan the contrast image
        // from within the site's browser context.
        const [fileChooser] = await Promise.all([
            page.waitForEvent("filechooser"),
            page.locator("#uploadBtn").click()
        ]);

        await fileChooser.setFiles(CONTRAST_FILE);
        await page.waitForTimeout(1000);

        original = await scanBoard(page);
    } finally {
        await browser.close();
    }

    validateGivens(original);

    solution = [...original];

    if (!solve(solution)) {
        throw new Error(
            "No Sudoku solution found. Check the crop and scan results."
        );
    }

    console.log("\nSolved Sudoku:");

    for (let row = 0; row < 9; row++) {
        console.log(solution.slice(row * 9, row * 9 + 9).join(" "));
    }

    const { plan, healthByIndex } = planIceMoves(
        original,
        solution,
        ice,
        MAX_MOVES
    );

    console.log("\nRecommended ice-breaking moves:");

    if (plan.length === 0) {
        console.log("No remaining ice can be hit from an empty cell.");
        return;
    }

    for (let i = 0; i < plan.length; i++) {
        const move = plan[i];

        console.log(
            `${i + 1}. Place ${move.digit} at ` +
            `row ${move.row + 1}, column ${move.col + 1}; ` +
            `hits ${move.damage} ice block(s), ` +
            `destroys ${move.destroyed} immediately.`
        );
    }

    console.log("\nEstimated ice remaining after planned moves:");

    for (const block of ice) {
        const remaining = healthByIndex[block.index];

        console.log(
            `R${block.row + 1}C${block.col + 1}: ` +
            `${block.health} -> ${remaining} HP`
        );
    }

    if (AUTO_ENTER_MOVES) {
        console.log("\nChrome is closed. Preparing to enter planned moves...");
        await enterMoves(plan, original, ice);
    } else {
        console.log(
            "\nAUTO_ENTER_MOVES is false. No numbers were entered."
        );
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
