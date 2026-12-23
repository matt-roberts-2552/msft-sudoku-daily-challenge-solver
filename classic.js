const { CROP_FILE } = require("./lib/paths");
const { captureBoard } = require("./lib/image");
const { withSudokuPage, scanBoard } = require("./lib/browser");
const { solve, validateGivens, printBoard } = require("./lib/solver");
const { promptAreaMode, promptFarmCount } = require("./lib/input");
const { runFarmLoop } = require("./lib/farm");

const DRY_RUN = false;
const DEFAULT_COMPLETIONS = 1;
const STOP_KEY = "Escape";

const SUDOKU_URL = "https://sudokuspoiler.com/sudoku/9";
const SCAN_PATH = "/sudoku/9/scan";

const DELAYS = {
    cellDelayMs: 120,
    clickToTypeDelayMs: 120,
    keyPressDelayMs: 110
};

async function solveClassicOnce() {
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
    return { original, solution };
}

async function solveClassicPuzzle() {
    return solveClassicOnce();
}

async function main() {
    const mode = await promptAreaMode();
    const targetCount = await promptFarmCount(mode, DEFAULT_COMPLETIONS);

    await runFarmLoop({
        gameName: "Classic",
        mode,
        targetCount,
        dryRun: DRY_RUN,
        stopKey: STOP_KEY,
        delays: DELAYS,
        focusDelayMs: 3000,
        solvePuzzle: solveClassicOnce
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
    solveClassicPuzzle
};