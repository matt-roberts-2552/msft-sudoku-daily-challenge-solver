const readline = require("readline");
const robot = require("robotjs");
const { uIOhook, UiohookKey } = require("uiohook-napi");
const { isValidRect, resolveBoardRect } = require("./screen");

function sleep(ms, signal) {
    if (signal?.aborted) return Promise.resolve();

    return new Promise(resolve => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        function onAbort() {
            clearTimeout(timer);
            resolve();
        }

        if (signal) {
            signal.addEventListener("abort", onAbort, { once: true });
        }
    });
}

async function promptAreaMode() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    const ask = question =>
        new Promise(resolve => {
            rl.question(question, answer => resolve(answer.trim().toLowerCase()));
        });

    try {
        const mode = await ask(
            "Solve area? [Enter = all, v = first 4 columns, h = first 4 rows, n = solve only, a = achievement]: "
        );

        if (mode === "a") {
            const sub = await ask(
                "\nAchievement finish sequence:\n" +
                "  7 = Finish with seven 7s\n" +
                "  x = Finish with an X in the center 3x3 block\n" +
                "  4 = Finish with the 4 corners last\n" +
                "  9 = Finish with the last 9 cells as 1-9 in order\n" +
                "Choose [7, x, 4, 9]: "
            );

            const achievementLabels = {
                "7": "Mode: achievement — finish with seven 7s",
                "x": "Mode: achievement — finish with center 3x3 X",
                "4": "Mode: achievement — finish with 4 corners last",
                "9": "Mode: achievement — finish with 1-9 in order"
            };

            if (!achievementLabels[sub]) {
                throw new Error("Invalid achievement option. Use 7, x, 4, or 9.");
            }

            console.log(achievementLabels[sub]);
            return `a${sub}`;
        }

        if (!["", "v", "h", "n"].includes(mode)) {
            throw new Error("Invalid option. Use v, h, n, a, or press Enter.");
        }

        const labels = {
            "": "Mode: entire board",
            v: "Mode: first 4 columns",
            h: "Mode: first 4 rows",
            n: "Mode: solve only (no automatic input)"
        };
        console.log(labels[mode]);

        return mode;
    } finally {
        rl.close();
    }
}

async function promptFarmCount(mode = "", defaultCount = 1) {
    // Partial entry and solve-only runs do not reach the completion screen
    if (["n", "v", "h"].includes(mode)) {
        return 1;
    }

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let answer;
    try {
        answer = await new Promise(resolve => {
            rl.question(
                `Number of consecutive completions? [Enter = ${defaultCount}]: `,
                input => resolve(input.trim())
            );
        });
    } finally {
        rl.close();
    }

    if (answer === "") return defaultCount;

    const count = Number(answer);
    if (!Number.isInteger(count) || count < 1) {
        throw new Error(`Invalid completion count "${answer}". Enter a positive whole number.`);
    }

    console.log(`Target completions: ${count}`);
    return count;
}

async function promptShouldEnter(
    question = "Enter the moves into the game automatically? [Y/n]: "
) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let answer;

    try {
        answer = await new Promise(resolve => {
            rl.question(question, input => resolve(input.trim().toLowerCase()));
        });
    } finally {
        rl.close();
    }

    if (!["", "y", "yes", "n", "no"].includes(answer)) {
        throw new Error("Invalid option. Use y, n, or press Enter.");
    }

    return answer !== "n" && answer !== "no";
}

function createExitWatcher(keyName = "Escape") {
    const controller = new AbortController();
    const targetCode = UiohookKey[keyName];

    if (targetCode === undefined) {
        throw new Error(`Unknown stop key "${keyName}" in UiohookKey.`);
    }

    let stopped = false;

    const onKeyDown = event => {
        if (event.keycode === targetCode && !controller.signal.aborted) {
            console.log(`\n[${keyName}] pressed — stopping automation...`);
            controller.abort();
        }
    };

    uIOhook.on("keydown", onKeyDown);
    uIOhook.start();

    console.log(`Press ${keyName} at any time to stop.`);

    return {
        signal: controller.signal,
        stop() {
            if (stopped) return;
            stopped = true;
            uIOhook.removeListener("keydown", onKeyDown);
            uIOhook.stop();
        }
    };
}

async function clickScreenPoint(x, y, {
    moveDelayMs = 80,
    clickHoldMs = 60,
    signal = null
} = {}) {
    if (signal?.aborted) return false;

    robot.moveMouse(Math.round(x), Math.round(y));

    if (moveDelayMs > 0) {
        await sleep(moveDelayMs, signal);
        if (signal?.aborted) return false;
    }

    if (clickHoldMs <= 0) {
        robot.mouseClick("left");
        return true;
    }

    let mouseDown = false;
    try {
        robot.mouseToggle("down", "left");
        mouseDown = true;
        await sleep(clickHoldMs, signal);
    } finally {
        if (mouseDown) {
            robot.mouseToggle("up", "left");
        }
    }

    return true;
}

async function pressKey(key, {
    keyPressDelayMs = 80,
    afterDelayMs = 80,
    signal = null
} = {}) {
    if (signal?.aborted) return false;

    const normalized = String(key);
    let keyDown = false;
    try {
        robot.keyToggle(normalized, "down");
        keyDown = true;
        await sleep(keyPressDelayMs, signal);
    } finally {
        if (keyDown) {
            robot.keyToggle(normalized, "up");
        }
    }

    if (signal?.aborted) return true;
    if (afterDelayMs > 0) {
        await sleep(afterDelayMs, signal);
    }
    return true;
}

const CENTER_X_INDICES = [
    3 * 9 + 3, // R4C4
    3 * 9 + 5, // R4C6
    4 * 9 + 4, // R5C5
    5 * 9 + 3, // R6C4
    5 * 9 + 5  // R6C6
];

const CORNER_INDICES = [
    0,         // R1C1
    8,         // R1C9
    8 * 9 + 0, // R9C1
    8 * 9 + 8  // R9C9
];

function formatCell(index) {
    return `R${Math.floor(index / 9) + 1}C${(index % 9) + 1}`;
}

function buildEntryQueue(original, solution, mode) {
    const emptyCells = Array.from({ length: 81 }, (_, i) => i)
        .filter(i => original[i] === 0);

    if (mode === "v") {
        return emptyCells.filter(i => i % 9 < 4);
    }

    if (mode === "h") {
        return emptyCells.filter(i => Math.floor(i / 9) < 4);
    }

    // 1. Finish with seven 7s
    if (mode === "a7") {
        const emptySevens = emptyCells.filter(i => solution[i] === 7);

        if (emptySevens.length < 7) {
            throw new Error(
                `Cannot finish with seven 7s: only ${emptySevens.length} empty "7" ` +
                "cell(s) exist on this board (the rest are already givens)."
            );
        }

        const tail = emptySevens.slice(-7);
        const tailSet = new Set(tail);
        const extraSevens = emptySevens.slice(0, -7);
        const others = emptyCells.filter(
            i => !tailSet.has(i) && solution[i] !== 7
        );

        return [...extraSevens, ...others, ...tail];
    }

    // 2. Finish with an X shape in the center 3x3 block
    if (mode === "ax") {
        const prefilled = CENTER_X_INDICES.filter(i => original[i] !== 0);

        if (prefilled.length > 0) {
            throw new Error(
                "Cannot leave the full center-block X for last — these cells are " +
                `already givens: ${prefilled.map(formatCell).join(", ")}.`
            );
        }

        const tail = CENTER_X_INDICES;
        const tailSet = new Set(tail);
        const head = emptyCells.filter(i => !tailSet.has(i));
        return [...head, ...tail];
    }

    // 3. Finish with the 4 corners last
    if (mode === "a4") {
        const prefilled = CORNER_INDICES.filter(i => original[i] !== 0);

        if (prefilled.length > 0) {
            throw new Error(
                "Cannot leave all 4 corners for last — these corners are " +
                `already givens: ${prefilled.map(formatCell).join(", ")}.`
            );
        }

        const tail = CORNER_INDICES;
        const tailSet = new Set(tail);
        const head = emptyCells.filter(i => !tailSet.has(i));
        return [...head, ...tail];
    }

    // 4. Finish with the final 9 cells as 1-9 in consecutive order
    if (mode === "a9") {
        const tail = [];
        const tailSet = new Set();

        for (let digit = 1; digit <= 9; digit++) {
            const matches = emptyCells.filter(
                i => solution[i] === digit && !tailSet.has(i)
            );

            if (matches.length === 0) {
                throw new Error(
                    `Cannot finish with 1-9 in order: digit ${digit} has no empty ` +
                    "cells left on this board."
                );
            }

            const chosen = matches[matches.length - 1];
            tail.push(chosen);
            tailSet.add(chosen);
        }

        const head = emptyCells.filter(i => !tailSet.has(i));
        return [...head, ...tail];
    }

    return emptyCells;
}

function getCellCoords(row, col, boardRect = null) {
    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const cellWidth = activeBoard.width / 9;
    const cellHeight = activeBoard.height / 9;

    return {
        x: Math.round(activeBoard.left + col * cellWidth + cellWidth / 2),
        y: Math.round(activeBoard.top + row * cellHeight + cellHeight / 2)
    };
}

async function focusBoard(
    waitMs = 1500,
    message = "Starting shortly...",
    signal = null,
    options = {}
) {
    if (signal?.aborted) return false;

    const {
        boardRect = null,
        targetCell = null,
        firstClickMoveDelayMs = 50,
        firstClickHoldMs = 50,
        betweenClicksMs = 350,
        secondClickMoveDelayMs = 30,
        secondClickHoldMs = 40
    } = options || {};

    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const hasTargetCell =
        targetCell &&
        Number.isInteger(targetCell.row) &&
        Number.isInteger(targetCell.col);

    const point = hasTargetCell
        ? getCellCoords(targetCell.row, targetCell.col, activeBoard)
        : {
              x: Math.round(activeBoard.left + activeBoard.width / 2),
              y: Math.round(activeBoard.top + activeBoard.height / 2)
          };

    const firstClicked = await clickScreenPoint(point.x, point.y, {
        moveDelayMs: firstClickMoveDelayMs,
        clickHoldMs: firstClickHoldMs,
        signal
    });
    if (!firstClicked || signal?.aborted) return false;

    if (betweenClicksMs > 0) {
        await sleep(betweenClicksMs, signal);
        if (signal?.aborted) return false;
    }

    // Second click guarantees active canvas focus if the first click only activated the window.
    const secondClicked = await clickScreenPoint(point.x, point.y, {
        moveDelayMs: secondClickMoveDelayMs,
        clickHoldMs: secondClickHoldMs,
        signal
    });
    if (!secondClicked || signal?.aborted) return false;

    const targetLabel = hasTargetCell
        ? `C${targetCell.col + 1}R${targetCell.row + 1} at (${point.x}, ${point.y})`
        : `board center (${point.x}, ${point.y})`;
    console.log(`Double-clicked ${targetLabel} to focus window. ${message}`);

    if (waitMs > 0) {
        await sleep(waitMs, signal);
    }

    return !signal?.aborted;
}

async function typeDigitAtCell(row, col, digit, {
    boardRect = null,
    moveDelayMs = 0,
    clickHoldMs = 0,
    clickToTypeDelayMs = 100,
    keyPressDelayMs = 80,
    cellDelayMs = 100,
    signal = null
} = {}) {
    if (signal?.aborted) return false;

    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const { x, y } = getCellCoords(row, col, activeBoard);
    const key = String(digit);

    const clicked = await clickScreenPoint(x, y, {
        moveDelayMs,
        clickHoldMs,
        signal
    });
    if (!clicked || signal?.aborted) return false;

    await sleep(clickToTypeDelayMs, signal);
    if (signal?.aborted) return false;

    let keyDown = false;
    try {
        robot.keyToggle(key, "down");
        keyDown = true;
        await sleep(keyPressDelayMs, signal);
    } finally {
        if (keyDown) {
            robot.keyToggle(key, "up");
        }
    }

    if (signal?.aborted) return true;
    await sleep(cellDelayMs, signal);
    return true;
}

async function enterSolution(original, solution, options = {}) {
    const {
        mode = "",
        dryRun = false,
        stopKey = "Escape",
        signal: externalSignal = null,
        boardRect = null,
        focusDelayMs = 1500,
        moveDelayMs = 0,
        clickHoldMs = 0,
        clickToTypeDelayMs = 100,
        keyPressDelayMs = 80,
        cellDelayMs = 100,
        safetyCheckEvery = 0,
        onSafetyCheck = null
    } = options;

    if (mode === "n") {
        console.log("Solve-only mode: skipping automatic input.");
        return {
            entered: 0,
            total: 0,
            queue: [],
            aborted: false,
            completedEarly: false
        };
    }

    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const queue = buildEntryQueue(original, solution, mode);
    const firstCell = queue.length > 0
        ? { row: Math.floor(queue[0] / 9), col: queue[0] % 9 }
        : null;

    let entered = 0;
    let completedEarly = false;
    const ownsWatcher = !dryRun && !externalSignal;
    const watcher = ownsWatcher ? createExitWatcher(stopKey) : null;
    const signal = externalSignal || watcher?.signal || null;

    try {
        if (!dryRun && firstCell) {
            await focusBoard(
                focusDelayMs,
                "Starting shortly...",
                signal,
                { boardRect: activeBoard, targetCell: firstCell }
            );
        }

        for (const i of queue) {
            if (signal?.aborted) break;

            const row = Math.floor(i / 9);
            const col = i % 9;
            const { x, y } = getCellCoords(row, col, activeBoard);

            console.log(
                `Cell (${row + 1}, ${col + 1}) -> ${solution[i]} at (${x}, ${y})`
            );

            if (!dryRun) {
                const typed = await typeDigitAtCell(row, col, solution[i], {
                    boardRect: activeBoard,
                    moveDelayMs,
                    clickHoldMs,
                    clickToTypeDelayMs,
                    keyPressDelayMs,
                    cellDelayMs,
                    signal
                });

                if (typed) entered++;
                if (signal?.aborted) break;

                if (
                    onSafetyCheck &&
                    safetyCheckEvery > 0 &&
                    entered > 0 &&
                    entered < queue.length &&
                    entered % safetyCheckEvery === 0
                ) {
                    const status = await onSafetyCheck({
                        entered,
                        total: queue.length,
                        remaining: queue.length - entered
                    });

                    if (status === "complete") {
                        completedEarly = true;
                        break;
                    }
                }
            } else {
                entered++;
            }
        }
    } finally {
        watcher?.stop();
    }

    if (dryRun) {
        console.log(`Dry run complete. ${entered} cells would be filled.`);
    } else if (signal?.aborted) {
        console.log(`Stopped early after entering ${entered} digits.`);
    } else if (completedEarly) {
        console.log(`Puzzle completed early after entering ${entered} digits.`);
    } else {
        console.log(`Finished entering ${entered} digits.`);
    }

    return {
        entered,
        total: queue.length,
        queue,
        aborted: Boolean(signal?.aborted),
        completedEarly
    };
}

module.exports = {
    sleep,
    promptAreaMode,
    promptFarmCount,
    promptShouldEnter,
    createExitWatcher,
    getCellCoords,
    focusBoard,
    clickScreenPoint,
    typeDigitAtCell,
    pressKey,
    enterSolution
};