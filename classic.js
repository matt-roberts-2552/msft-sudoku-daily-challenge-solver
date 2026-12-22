const { CROP_FILE } = require("./lib/paths");
const { captureBoard } = require("./lib/image");
const { withSudokuPage, scanBoard } = require("./lib/browser");
const { solve, validateGivens, printBoard } = require("./lib/solver");
const { promptAreaMode, enterSolution } = require("./lib/input");

const DRY_RUN = false;
const SUDOKU_URL = "https://sudokuspoiler.com/sudoku/9";
const SCAN_PATH = "/sudoku/9/scan";

const DELAYS = {
    cellDelayMs: 120,
    clickToTypeDelayMs: 120,
    keyPressDelayMs: 110
};

async function main() {
    const mode = await promptAreaMode();

    await captureBoard(CROP_FILE);

    const original = await withSudokuPage(
        SUDOKU_URL,
        CROP_FILE,
        page => scanBoard(page, CROP_FILE, SCAN_PATH)
    );

    validateGivens(original);

    const solution = [...original];

    if (!solve(solution)) {
        throw new Error("No solution found. Check the scan results.");
    }

    printBoard(solution);

    if (mode === "n") {
        console.log("\nSolve-only mode selected. No digits were entered.");
        return;
    }

    console.log("\nBrowser closed. Preparing to enter the solution...");

    await enterSolution(original, solution, {
        mode,
        dryRun: DRY_RUN,
        stopKey: "Escape", // Change to e.g. "F12" if Escape pauses the game
        focusDelayMs: 3000,
        ...DELAYS
    });
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
