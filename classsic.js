
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const robot = require("robotjs");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const readline = require("readline");
const { BOARD } = require("./config");
// ---------- CONFIGURATION ----------

const DIR = __dirname;
const CROP_FILE = path.join(DIR, "sudoku-crop.png");


// Start with true. Change to false after testing.
const DRY_RUN = false;

const SCAN_URL = "https://sudokuspoiler.com/sudoku/9/scan";
const CELL_DELAY_MS = 120;
const CLICK_TO_TYPE_DELAY_MS = 120;
const KEY_PRESS_DELAY_MS = 110;

// ----------------------------------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

async function scanBoard(browserPage) {
    const imageBuffer = fs.readFileSync(CROP_FILE);
    const imageBase64 = imageBuffer.toString("base64");

    const result = await browserPage.evaluate(async ({ imageBase64 }) => {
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
            headers: {
                Referer: "https://sudokuspoiler.com/sudoku/9"
            },
            body: form
        });

        const text = await response.text();

        if (!response.ok) {
            throw new Error(`Scan failed: HTTP ${response.status}: ${text}`);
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
    // Choose the empty cell with the fewest candidates.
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
            throw new Error(`Invalid digit at cell ${i}: ${value}`);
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


async function enterSolution(original, solution, mode = "") {
    const cellWidth = BOARD.width / 9;
    const cellHeight = BOARD.height / 9;

    let entered = 0;

    if (!DRY_RUN) {
        const centerX = Math.round(BOARD.left + BOARD.width / 2);
        const centerY = Math.round(BOARD.top + BOARD.height / 2);

        robot.moveMouse(centerX, centerY);
        robot.mouseClick();

        console.log("Focused game window. Starting shortly...");
        await sleep(1500);
    }

    for (let i = 0; i < 81; i++) {
        const row = Math.floor(i / 9);
        const col = i % 9;

        // v = first 4 columns; h = first 4 rows.
        if (mode === "v" && col >= 4) continue;
        if (mode === "h" && row >= 4) continue;

        // Don't overwrite existing numbers.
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



async function main() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let mode;

    try {
        mode = await new Promise(resolve => {
            rl.question(
                "Solve which area? [Enter = all, v = first 4 columns, h = first 4 rows]: ",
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

    // 1. Capture the board before opening Playwright.
    await captureBoard();

    const browser = await chromium.launch({
        headless: false,
        channel: "chrome"
    });

    let original;
    let solution;

    try {
        const context = await browser.newContext({
            ignoreHTTPSErrors: true
        });

        const page = await context.newPage();

        await page.goto("https://sudokuspoiler.com/sudoku/9", {
            waitUntil: "domcontentloaded"
        });

        const [fileChooser] = await Promise.all([
            page.waitForEvent("filechooser"),
            page.locator("#uploadBtn").click()
        ]);

        await fileChooser.setFiles(CROP_FILE);
        await page.waitForTimeout(1500);

        original = await scanBoard(page);
        validateGivens(original);

        solution = [...original];

        if (!solve(solution)) {
            throw new Error("No solution found. Check the scan results.");
        }

        console.log("\nSolved grid:");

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
