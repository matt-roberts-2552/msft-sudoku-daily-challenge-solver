const sharp = require("sharp");
const { CROP_FILE, CONTRAST_FILE, CLEAN_FILE } = require("./lib/paths");
const { captureBoard, createContrastImage } = require("./lib/image");
const {
    withSudokuPage,
    scanBoard,
    applyMaskAndSolve
} = require("./lib/browser");
const { solve, validateSolution, printBoard } = require("./lib/solver");
const { promptAreaMode, promptFarmCount } = require("./lib/input");
const { runFarmLoop } = require("./lib/farm");

const DRY_RUN = false;
const DEFAULT_COMPLETIONS = 1;
const STOP_KEY = "Escape";

const SUDOKU_URL = "https://sudokuspoiler.com/irregularsudoku/9";
const SCAN_PATH = "/irregularsudoku/9/scan";

const DELAYS = {
    cellDelayMs: 100,
    clickToTypeDelayMs: 100,
    keyPressDelayMs: 80
};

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

    const wallThreshold = 2;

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

async function solveIrregularOnce() {
    await captureBoard(CROP_FILE);
    await createContrastImage({
        inputFile: CROP_FILE,
        outputFile: CONTRAST_FILE,
        multiplier: 3,
        offset: -180
    });
    await removeDigitsFromContrast();

    let original;
    let solution;
    let mask;

    await withSudokuPage(SUDOKU_URL, CROP_FILE, async page => {
        original = await scanBoard(page, CROP_FILE, SCAN_PATH, {
            logGrid: true
        });

        mask = await detectIrregularMask();

        const websiteSolution = await applyMaskAndSolve(page, original, mask);
        const localSolution = [...original];

        if (!solve(localSolution, mask)) {
            throw new Error(
                "Local solver found no solution. Check the scanned clues and mask."
            );
        }

        validateSolution(original, localSolution, mask);

        if (websiteSolution.some((value, index) => value !== localSolution[index])) {
            throw new Error(
                "The website solution differs from the locally validated solution. " +
                "Nothing will be typed into the game."
            );
        }

        solution = websiteSolution;
        printBoard(solution, "Verified solved grid:");
    });

    return { original, solution, mask };
}

async function solveIrregularPuzzle() {
    return solveIrregularOnce();
}

async function main() {
    const mode = await promptAreaMode();
    const targetCount = await promptFarmCount(mode, DEFAULT_COMPLETIONS);

    await runFarmLoop({
        gameName: "Irregular",
        mode,
        targetCount,
        dryRun: DRY_RUN,
        stopKey: STOP_KEY,
        delays: DELAYS,
        focusDelayMs: 3000,
        solvePuzzle: solveIrregularOnce
    });
}

if (require.main === module) {
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = {
    DELAYS,
    solveIrregularPuzzle
};