const { SKIP_ANIMATIONS = true } = require("../config");
const { DEBUG_UNEXPECTED_FILE, DEBUG_SCAN_FAIL_FILE } = require("./paths");
const {
    sleep,
    createExitWatcher,
    clickScreenPoint,
    typeDigitAtCell,
    enterSolution
} = require("./input");
const {
    DEFAULT_TIMING,
    SAME_BOARD_MAX_DIFF,
    loadCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    assertGameWindowOpen,
    detectCompletionScreen,
    findEmptyCells,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen,
    resolveBoardRect,
    ensureActiveBoardRect
} = require("./screen");
const {
    createRepairTracker,
    createRunStats,
    createGameStats,
    recordFarmRun,
    printRunSummary
} = require("./stats");
const {
    startLogSession,
    formatDuration,
    logBanner,
    logFooter
} = require("./logger");

// Used only on the rare retry when a missed cell is re-entered.
const DEFAULT_REPAIR_DELAYS = {
    moveDelayMs: 50,
    clickHoldMs: 50,
    clickToTypeDelayMs: 160,
    keyPressDelayMs: 110,
    cellDelayMs: 180
};

function resolveFarmDelays(delays = {}, timing = {}) {
    const base = {
        moveDelayMs: delays?.moveDelayMs ?? 0,
        clickHoldMs: delays?.clickHoldMs ?? 0,
        clickToTypeDelayMs: delays?.clickToTypeDelayMs ?? 100,
        keyPressDelayMs: delays?.keyPressDelayMs ?? 80,
        cellDelayMs: delays?.cellDelayMs ?? 100
    };

    const masterDelay = timing?.farmDelayMs;
    if (
        typeof masterDelay === "number" &&
        Number.isFinite(masterDelay) &&
        masterDelay >= 0
    ) {
        const ms = Math.round(masterDelay);
        base.clickToTypeDelayMs = ms;
        base.keyPressDelayMs = ms;
        base.cellDelayMs = ms;
    }

    return base;
}

function formatCellInk(cells) {
    return cells
        .map(c => `C${c.col + 1}R${c.row + 1} (ink=${(c.inkFraction * 100).toFixed(2)}%)`)
        .join(", ");
}

function getSkipClickPoint(calibration, boardRect) {
    const override = calibration?.animationSkipPoint;
    if (
        override &&
        Number.isFinite(override.x) &&
        Number.isFinite(override.y)
    ) {
        return {
            x: Math.round(override.x),
            y: Math.round(override.y)
        };
    }

    const x = Math.round(boardRect.left + boardRect.width / 2);
    let y = Math.round(boardRect.top + boardRect.height / 2);

    // Stay above Done / Play Again so skip clicks avoid triggering either button
    const buttonsTop = Math.min(
        calibration?.playAgain?.top ?? Infinity,
        calibration?.done?.top ?? Infinity
    );
    if (Number.isFinite(buttonsTop)) {
        y = Math.min(y, Math.round(buttonsTop - 50));
    }

    // boardRect stores { left, top, width, height } without a .bottom property
    const boardBottom = Number.isFinite(boardRect.bottom)
        ? boardRect.bottom
        : boardRect.top + boardRect.height;

    // Clamp inside the board area so clicks stay inside the game window
    // and below the top toolbar icons
    y = Math.max(boardRect.top + 20, Math.min(boardBottom - 20, y));

    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(
            `Invalid animation skip coordinates (${x}, ${y}) derived from boardRect: ` +
            JSON.stringify(boardRect)
        );
    }

    return { x, y };
}

async function clickToSkipAnimation({
    calibration,
    boardRect,
    initialDelayMs = 0,
    clicks = 1,
    clickGapMs = 250,
    afterDelayMs = 0,
    label = "animation",
    signal = null
}) {
    if (clicks <= 0 || signal?.aborted) return;

    if (initialDelayMs > 0) {
        await sleep(initialDelayMs, signal);
        if (signal?.aborted) return;
    }

    await assertGameWindowOpen(calibration);
    if (signal?.aborted) return;

    const { x, y } = getSkipClickPoint(calibration, boardRect);
    console.log(`Skipping ${label} (${clicks} click(s) at ${x}, ${y})...`);

    for (let i = 0; i < clicks; i++) {
        if (signal?.aborted) return;

        await clickScreenPoint(x, y, {
            moveDelayMs: 30,
            clickHoldMs: 40,
            signal
        });

        if (i < clicks - 1 && clickGapMs > 0) {
            await sleep(clickGapMs, signal);
        }
    }

    if (afterDelayMs > 0) {
        await sleep(afterDelayMs, signal);
    }
}

async function waitForBoardVisible({
    calibration,
    boardRect,
    timeoutMs,
    pollMs,
    consecutiveNeeded = 2,
    prevFingerprint = null,
    requireTransition = false,
    allowAutoRelocate = false,
    autoRelocateAfterMs = 1200,
    context = "",
    signal
}) {
    const start = Date.now();
    let streak = 0;
    let unknownStreak = 0;
    let lastRelocateAttemptAt = start;
    let activeCal = calibration;
    let activeBoard = boardRect;
    let sawCompletionClear = !requireTransition;
    let lastScreen = null;
    let lastState = "unknown";
    let lastBoard = null;
    let lastDiagLogAt = 0;

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(activeCal);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, activeCal, activeBoard);
        lastState = classified.state;
        lastBoard = classified.board;

        if (classified.state !== "completion") {
            sawCompletionClear = true;
        }

        if (classified.state === "board" && sawCompletionClear) {
            unknownStreak = 0;
            const fp = await computeBoardFingerprint(lastScreen, activeBoard);
            const diff = prevFingerprint ? boardDifference(prevFingerprint, fp) : Infinity;

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= consecutiveNeeded) {
                    return {
                        screenBuffer: lastScreen,
                        fingerprint: fp,
                        diff,
                        boardRect: activeBoard,
                        calibration: activeCal
                    };
                }
            } else {
                streak = 0;
                console.log(
                    `Board still matches previous puzzle (diff=${diff.toFixed(2)}); waiting...`
                );
            }
        } else {
            streak = 0;
            if (classified.state === "unknown") {
                unknownStreak++;
                if (
                    allowAutoRelocate &&
                    sawCompletionClear &&
                    unknownStreak >= 2 &&
                    Date.now() - lastRelocateAttemptAt >= autoRelocateAfterMs
                ) {
                    lastRelocateAttemptAt = Date.now();
                    const ensured = await ensureActiveBoardRect(
                        lastScreen,
                        activeCal,
                        activeBoard,
                        { persist: true, label: context || "farming board" }
                    );
                    if (ensured.found && ensured.shifted) {
                        activeCal = ensured.calibration;
                        activeBoard = ensured.boardRect;
                        prevFingerprint = null;
                        unknownStreak = 0;
                        continue;
                    }
                    // Throttle repeat full-screen scans while waiting on a loading screen
                    lastRelocateAttemptAt = Date.now() + 1300;
                }

                if (classified.board) {
                    const now = Date.now();
                    if (now - lastDiagLogAt >= 1500) {
                        const contextTag = context ? ` (${context})` : "";
                        console.log(
                            `Waiting for Sudoku board${contextTag}: screen state is "unknown" ` +
                            `(lines=${classified.board.verticalLines}V/${classified.board.horizontalLines}H, ` +
                            `contrast=${classified.board.contrast})...`
                        );
                        lastDiagLogAt = now;
                    }
                }
            } else {
                unknownStreak = 0;
            }
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    const contextNote = context ? ` [${context}]` : "";
    const diagNote = lastBoard
        ? `, lines=${lastBoard.verticalLines}V/${lastBoard.horizontalLines}H, contrast=${lastBoard.contrast}`
        : "";

    throw new Error(
        `Timed out after ${timeoutMs} ms waiting for an active Sudoku board${contextNote} ` +
        `(last screen state: ${lastState}${diagNote}). ` +
        "Ensure the board is visible or run `node calibrate.js` if layout changed."
    );
}

async function waitForCompletionScreen({
    calibration,
    timeoutMs,
    pollMs,
    signal
}) {
    const start = Date.now();
    let streak = 0;
    let lastScreen = null;
    let lastReason = "";
    let lastReasonLogAt = 0;
    let loggedFallback = false;

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const detection = await detectCompletionScreen(lastScreen, calibration);
        if (detection.visible) {
            if (detection.usedFallback && !loggedFallback) {
                loggedFallback = true;
                console.log(
                    "Completion screen matched via window fallback " +
                    `(Play Again at ${detection.playAgain.centerX}, ` +
                    `${detection.playAgain.centerY}).`
                );
            }

            streak++;
            if (streak >= 2) {
                return { screenBuffer: lastScreen, detection };
            }
        } else {
            streak = 0;
            const reason = detection.reason || "Completion screen not detected.";
            const now = Date.now();
            if (reason !== lastReason || now - lastReasonLogAt >= 2000) {
                console.log(`Waiting for completion re-check: ${reason}`);
                lastReason = reason;
                lastReasonLogAt = now;
            }
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    const reasonNote = lastReason ? ` (last reason: ${lastReason})` : "";
    throw new Error(
        `Timed out after ${timeoutMs} ms waiting for the completion screen ` +
        `(Congratulations / Done / Play Again)${reasonNote}.`
    );
}

async function waitForCompletionOrRepair({
    calibration,
    boardRect,
    queue,
    solution,
    timing,
    repairDelays,
    skipAnimations = true,
    skipInitialAnimation = true,
    repairTracker = null,
    signal
}) {
    const tracker = repairTracker || createRepairTracker();
    const maxAttempts = Math.max(0, timing.repairMaxAttempts ?? 3);
    const maxMissing = Math.max(1, timing.repairMaxMissingCells ?? 10);
    const initialRepairWaitMs = Math.max(1000, timing.repairCheckWaitMs ?? 2200);
    const checkWindowMs = Math.max(2000, timing.completionPollMs * 5);

    const repairAnimStartWaitMs = Math.max(0, timing.repairAnimStartWaitMs ?? 250);
    const repairAnimStartPollMs = Math.max(100, timing.repairAnimStartPollMs ?? 200);
    const repairAnimStartTimeoutMs = Math.max(500, timing.repairAnimStartTimeoutMs ?? 3000);
    const repairCompletionSkipDelayMs = Math.max(0, timing.repairCompletionSkipDelayMs ?? 350);
    const repairSkipRetryGapMs = Math.max(400, timing.repairSkipRetryGapMs ?? 1200);
    const repairSkipMaxRetryClicks = Math.max(0, timing.repairSkipMaxRetryClicks ?? 3);

    let totalRepairsDone = 0;
    let remainingFinalTimeoutMs = timing.completionTimeoutMs;
    let lastReason = "";
    let lastReasonKey = "";
    let lastReasonLogAt = 0;
    let loggedFallback = false;
    let needsPostRepairSkip = false;
    let lastSkipClickAt = 0;
    let followUpSkipClicks = 0;

    async function waitForRepairAnimationStart() {
        if (repairAnimStartWaitMs > 0) {
            await sleep(repairAnimStartWaitMs, signal);
            if (signal?.aborted) return "aborted";
        }

        const waitStart = Date.now();
        while (Date.now() - waitStart <= repairAnimStartTimeoutMs) {
            if (signal?.aborted) return "aborted";

            await assertGameWindowOpen(calibration);
            const snap = await captureScreenBuffer();
            const classified = await classifyScreen(snap, calibration, boardRect);

            if (classified.state === "completion") {
                return "completion";
            }

            if (classified.state === "unknown") {
                return "started";
            }

            await sleep(repairAnimStartPollMs, signal);
        }

        return "still_board";
    }

    function markMissedCellsRepaired() {
        for (const entry of tracker.missedByIndex.values()) {
            entry.repaired = true;
        }
    }

    if (skipAnimations && skipInitialAnimation) {
        await clickToSkipAnimation({
            calibration,
            boardRect,
            initialDelayMs: timing.completionSkipInitialDelayMs,
            clicks: timing.completionSkipClicks,
            clickGapMs: timing.completionSkipClickGapMs,
            afterDelayMs: timing.completionSkipAfterMs,
            label: "completion animation",
            signal
        });
    } else {
        await sleep(timing.afterLastDigitWaitMs, signal);
    }
    if (signal?.aborted) return null;

    for (let repairAttempt = 0; repairAttempt <= maxAttempts; repairAttempt++) {
        const isFinalAttempt = repairAttempt === maxAttempts;
        const phaseTimeoutMs = isFinalAttempt
            ? remainingFinalTimeoutMs
            : initialRepairWaitMs + checkWindowMs;
        const start = Date.now();
        let completionStreak = 0;
        let missingStreak = 0;
        let lastMissingKeys = "";
        let lastMissing = [];
        let lastLowestFilled = [];
        let lastScreen = null;
        let lastState = "unknown";

        while (Date.now() - start <= phaseTimeoutMs) {
            if (signal?.aborted) return null;

            await assertGameWindowOpen(calibration);
            lastScreen = await captureScreenBuffer();

            const classified = await classifyScreen(lastScreen, calibration, boardRect);
            lastState = classified.state;

            if (classified.state === "completion") {
                needsPostRepairSkip = false;
                if (classified.completion.usedFallback && !loggedFallback) {
                    loggedFallback = true;
                    console.log(
                        "Completion screen matched via window fallback " +
                        `(Play Again at ${classified.completion.playAgain.centerX}, ` +
                        `${classified.completion.playAgain.centerY}).`
                    );
                }

                completionStreak++;
                missingStreak = 0;

                if (completionStreak >= 2) {
                    markMissedCellsRepaired();
                    return {
                        screenBuffer: lastScreen,
                        detection: classified.completion,
                        repairsDone: totalRepairsDone
                    };
                }
            } else {
                completionStreak = 0;

                if (classified.state === "unknown") {
                    if (skipAnimations && needsPostRepairSkip) {
                        needsPostRepairSkip = false;
                        await clickToSkipAnimation({
                            calibration,
                            boardRect,
                            initialDelayMs: repairCompletionSkipDelayMs,
                            clicks: timing.completionSkipClicks,
                            clickGapMs: timing.completionSkipClickGapMs,
                            afterDelayMs: timing.completionSkipAfterMs,
                            label: "completion animation (post-repair)",
                            signal
                        });
                        lastSkipClickAt = Date.now();
                        followUpSkipClicks = 0;
                        if (signal?.aborted) return null;
                        continue;
                    }

                    const reason =
                        classified.completion?.reason ||
                        "Completion screen not detected.";
                    const reasonKey = reason.split(" (")[0];
                    const now = Date.now();
                    if (reasonKey !== lastReasonKey || now - lastReasonLogAt >= 2000) {
                        console.log(`Waiting for completion screen: ${reason}`);
                        lastReason = reason;
                        lastReasonKey = reasonKey;
                        lastReasonLogAt = now;
                    } else {
                        lastReason = reason;
                    }

                    if (
                        skipAnimations &&
                        totalRepairsDone > 0 &&
                        followUpSkipClicks < repairSkipMaxRetryClicks &&
                        Date.now() - lastSkipClickAt >= repairSkipRetryGapMs
                    ) {
                        followUpSkipClicks++;
                        await clickToSkipAnimation({
                            calibration,
                            boardRect,
                            initialDelayMs: 0,
                            clicks: 1,
                            clickGapMs: 0,
                            afterDelayMs: 0,
                            label: `completion animation follow-up ${followUpSkipClicks}/${repairSkipMaxRetryClicks}`,
                            signal
                        });
                        lastSkipClickAt = Date.now();
                        if (signal?.aborted) return null;
                    }
                }

                if (
                    !isFinalAttempt &&
                    classified.state === "board" &&
                    Date.now() - start >= initialRepairWaitMs
                ) {
                    const check = await findEmptyCells(lastScreen, boardRect, queue);
                    lastLowestFilled = check.lowestFilled;

                    if (check.empty.length > 0) {
                        const keys = check.empty.map(c => c.index).join(",");
                        if (keys === lastMissingKeys) {
                            missingStreak++;
                        } else {
                            missingStreak = 1;
                            lastMissingKeys = keys;
                            lastMissing = check.empty;
                        }

                        if (missingStreak >= 2) {
                            break;
                        }
                    } else {
                        missingStreak = 0;
                        lastMissingKeys = "";
                        lastMissing = [];
                    }
                }
            }

            await sleep(timing.completionPollMs, signal);
        }

        if (signal?.aborted) return null;

        if (!isFinalAttempt && missingStreak >= 2 && lastMissing.length > 0) {
            if (lastMissing.length > maxMissing) {
                await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
                throw new Error(
                    `Detected ${lastMissing.length} seemingly empty cells (cap: ${maxMissing}). ` +
                    "Aborting repair to avoid clicking inaccurately; check debug-unexpected.png."
                );
            }

            const repairPhaseStart = Date.now();
            let verifiedBoard = false;

            try {
                totalRepairsDone++;
                const marginNote = lastLowestFilled.length
                    ? ` | lowest filled: ${formatCellInk(lastLowestFilled.slice(0, 1))}`
                    : "";
                console.log(
                    `\n[Repair ${totalRepairsDone}/${maxAttempts}] Missing cell(s): ` +
                    `${formatCellInk(lastMissing)}${marginNote}`
                );

                await sleep(timing.repairBetweenAttemptsMs ?? 600, signal);
                if (signal?.aborted) return null;

                await assertGameWindowOpen(calibration);
                const verifySnap = await captureScreenBuffer();
                const verifyClass = await classifyScreen(verifySnap, calibration, boardRect);

                if (verifyClass.state === "completion") {
                    markMissedCellsRepaired();
                    return {
                        screenBuffer: verifySnap,
                        detection: verifyClass.completion,
                        repairsDone: totalRepairsDone - 1
                    };
                }

                if (verifyClass.state !== "board") {
                    await saveDebugScreenshot(verifySnap, DEBUG_UNEXPECTED_FILE);
                    throw new Error(
                        `Cannot repair missing cells: screen changed to "${verifyClass.state}".`
                    );
                }

                verifiedBoard = true;
                tracker.repairRounds++;

                for (const cell of lastMissing) {
                    if (signal?.aborted) return null;

                    const digit = solution[cell.index];
                    let entry = tracker.missedByIndex.get(cell.index);
                    if (!entry) {
                        entry = {
                            cell: `C${cell.col + 1}R${cell.row + 1}`,
                            row: cell.row + 1,
                            col: cell.col + 1,
                            index: cell.index,
                            value: digit,
                            attempts: 1,
                            repairAttempts: 0,
                            inkPercentHistory: [],
                            repaired: false
                        };
                        tracker.missedByIndex.set(cell.index, entry);
                    }

                    entry.inkPercentHistory.push(
                        Number((cell.inkFraction * 100).toFixed(2))
                    );
                    entry.repairAttempts++;
                    entry.attempts = 1 + entry.repairAttempts;
                    tracker.totalRepairEntries++;

                    console.log(`  Re-entering C${cell.col + 1}R${cell.row + 1} -> ${digit}`);
                    await typeDigitAtCell(cell.row, cell.col, digit, {
                        boardRect,
                        ...repairDelays,
                        signal
                    });
                }
            } finally {
                if (verifiedBoard) {
                    tracker.repairMs += Date.now() - repairPhaseStart;
                }
            }

            remainingFinalTimeoutMs = timing.completionTimeoutMs;
            lastReason = "";
            lastReasonKey = "";
            lastReasonLogAt = 0;
            followUpSkipClicks = 0;

            if (skipAnimations) {
                const animStatus = await waitForRepairAnimationStart();
                if (animStatus === "aborted" || signal?.aborted) return null;

                if (animStatus === "started") {
                    needsPostRepairSkip = false;
                    await clickToSkipAnimation({
                        calibration,
                        boardRect,
                        initialDelayMs: repairCompletionSkipDelayMs,
                        clicks: timing.completionSkipClicks,
                        clickGapMs: timing.completionSkipClickGapMs,
                        afterDelayMs: timing.completionSkipAfterMs,
                        label: "completion animation (post-repair)",
                        signal
                    });
                    lastSkipClickAt = Date.now();
                } else if (animStatus === "completion") {
                    needsPostRepairSkip = false;
                } else {
                    needsPostRepairSkip = true;
                    console.log(
                        "Board still visible after repair; delaying skip clicks until the animation starts."
                    );
                }
            } else {
                needsPostRepairSkip = false;
                await sleep(timing.afterLastDigitWaitMs, signal);
            }
            continue;
        }

        if (!isFinalAttempt) {
            if (lastState === "board" && lastLowestFilled.length > 0) {
                console.log(
                    "Board still visible, but no empty cells detected " +
                    `(lowest ink: ${formatCellInk(lastLowestFilled)}). ` +
                    "Waiting out remaining completion timeout..."
                );
            }
            remainingFinalTimeoutMs = Math.max(
                3000,
                timing.completionTimeoutMs - (Date.now() - start)
            );
            repairAttempt = maxAttempts - 1;
            continue;
        }

        if (lastScreen) {
            await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
        }

        const extraDiag =
            lastState === "board" && lastLowestFilled.length > 0
                ? ` Lowest ink cells: ${formatCellInk(lastLowestFilled)}.`
                : "";
        const reasonNote = lastReason ? `, last reason: ${lastReason}` : "";

        throw new Error(
            `Timed out after ${timing.completionTimeoutMs} ms waiting for the completion screen ` +
            `(last state: ${lastState}, repairs attempted: ${totalRepairsDone}${reasonNote}).${extraDiag}`
        );
    }
}

async function waitForNewBoardAfterPlayAgain({
    calibration,
    boardRect,
    prevFingerprint,
    timing,
    skipAnimations = true,
    signal
}) {
    const start = Date.now();
    const retryAfterMs = Math.min(4000, Math.round(timing.newBoardTimeoutMs * 0.4));
    let retriedClick = false;
    let sawCompletionClear = false;
    let streak = 0;
    let unknownStreak = 0;
    let lastRelocateAttemptAt = start;
    let activeCal = calibration;
    let activeBoard = boardRect;
    let activePrevFp = prevFingerprint;
    let lastScreen = null;
    let lastState = "unknown";

    while (Date.now() - start <= timing.newBoardTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(activeCal);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, activeCal, activeBoard);
        lastState = classified.state;

        if (classified.state !== "completion") {
            sawCompletionClear = true;
        } else if (!retriedClick && Date.now() - start >= retryAfterMs) {
            retriedClick = true;
            const { centerX, centerY } = classified.completion.playAgain;
            console.log(
                `Completion screen still visible — retrying Play Again at (${centerX}, ${centerY}).`
            );
            await clickScreenPoint(centerX, centerY, { signal });

            if (skipAnimations) {
                await clickToSkipAnimation({
                    calibration: activeCal,
                    boardRect: activeBoard,
                    initialDelayMs: timing.playAgainSkipDelayMs,
                    clicks: timing.playAgainSkipClicks,
                    clickGapMs: timing.playAgainSkipClickGapMs,
                    afterDelayMs: 0,
                    label: "Play Again animation",
                    signal
                });
            }
        }

        if (classified.state === "board" && sawCompletionClear) {
            unknownStreak = 0;
            const fp = await computeBoardFingerprint(lastScreen, activeBoard);
            const diff = activePrevFp ? boardDifference(activePrevFp, fp) : Infinity;

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= 2) {
                    return {
                        screenBuffer: lastScreen,
                        fingerprint: fp,
                        diff,
                        elapsedMs: Date.now() - start,
                        boardRect: activeBoard,
                        calibration: activeCal
                    };
                }
            } else {
                streak = 0;
                console.log(
                    `Board still matches previous puzzle (diff=${diff.toFixed(2)}); waiting...`
                );
            }
        } else {
            streak = 0;
            if (classified.state === "unknown" && sawCompletionClear) {
                unknownStreak++;
                if (unknownStreak >= 2 && Date.now() - lastRelocateAttemptAt >= 1500) {
                    lastRelocateAttemptAt = Date.now();
                    const ensured = await ensureActiveBoardRect(
                        lastScreen,
                        activeCal,
                        activeBoard,
                        { persist: true, label: "Play Again transition" }
                    );
                    if (ensured.found && ensured.shifted) {
                        activeCal = ensured.calibration;
                        activeBoard = ensured.boardRect;
                        activePrevFp = null;
                        unknownStreak = 0;
                        continue;
                    }
                    lastRelocateAttemptAt = Date.now() + 1000;
                }
            } else {
                unknownStreak = 0;
            }
        }

        await sleep(timing.newBoardPollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timing.newBoardTimeoutMs} ms waiting for the next puzzle ` +
        `after clicking Play Again (last screen state: ${lastState}). ` +
        "Run `node calibrate.js` if the board or completion screen moved."
    );
}

async function runFarmLoop({
    gameName,
    mode,
    targetCount = 1,
    dryRun = false,
    stopKey = "Escape",
    delays,
    farmDelays = null,
    repairDelays = DEFAULT_REPAIR_DELAYS,
    skipAnimations = SKIP_ANIMATIONS,
    focusDelayMs = 3000,
    solvePuzzle
}) {
    if (mode === "n") {
        const logSession = startLogSession({ logToFile: false });
        try {
            console.log(
                `Starting ${gameName} (solve-only) | Runtime: ${formatDuration(logSession.getElapsedMs())}`
            );
            await solvePuzzle({ game: 1, attempt: 1, signal: null });
            console.log("\nSolve-only mode selected. No digits were entered.");
        } finally {
            logSession.close();
        }
        return;
    }

    const farming = targetCount > 1 && !dryRun;
    let activeCalibration = loadCalibration({ required: farming });
    const timing = activeCalibration?.timing || DEFAULT_TIMING;
    let boardRect = resolveBoardRect(activeCalibration);
    const hasVisualSafety = Boolean(activeCalibration?.banner && activeCalibration?.playAgain);
    const activeDelays = farming
        ? resolveFarmDelays(farmDelays || delays, timing)
        : delays;
    const shouldSkipAnimations = Boolean(skipAnimations);

    const logSession = startLogSession({
        fileName: "farm.log",
        logToFile: farming,
        sessionTitle: farming
            ? `${gameName.toUpperCase()} FARM SESSION | mode=${mode || "all"} | target=${targetCount}`
            : null
    });

    let watcher = null;
    let signal = null;
    let completedCount = 0;
    let totalRepairedGames = 0;
    let prevFingerprint = null;
    let runError = null;
    let runStats = null;

    try {
        if (farming) {
            console.log(
                `Active farming delays (ms): move=${activeDelays.moveDelayMs}, ` +
                `hold=${activeDelays.clickHoldMs}, clickToType=${activeDelays.clickToTypeDelayMs}, ` +
                `keyPress=${activeDelays.keyPressDelayMs}, cell=${activeDelays.cellDelayMs}`
            );
        }

        runStats = farming
            ? createRunStats({
                  gameName,
                  mode,
                  targetCount,
                  skipAnimations: shouldSkipAnimations,
                  timingConfig: timing,
                  entryDelays: activeDelays
              })
            : null;

        watcher = dryRun ? null : createExitWatcher(stopKey);
        signal = watcher?.signal || null;

        for (let game = 1; game <= targetCount; game++) {
            if (signal?.aborted) break;

            const gameStartAt = Date.now();
            const currentGame = runStats ? createGameStats(game, gameStartAt) : null;
            if (runStats && currentGame) {
                runStats.games.push(currentGame);
            }

            const runtimeLabel = formatDuration(logSession.getElapsedMs());
            if (targetCount > 1) {
                logBanner(`${gameName} Game ${game}/${targetCount} | Runtime: ${runtimeLabel}`);
            } else {
                console.log(`\nStarting ${gameName} Game 1/1 | Runtime: ${runtimeLabel}`);
            }

            if (!dryRun) {
                await assertGameWindowOpen(activeCalibration);

                if (hasVisualSafety) {
                    const initial = await waitForBoardVisible({
                        calibration: activeCalibration,
                        boardRect,
                        timeoutMs: game === 1 ? 5000 : timing.newBoardTimeoutMs,
                        pollMs: timing.newBoardPollMs,
                        consecutiveNeeded: game === 1 ? 1 : 2,
                        prevFingerprint: game === 1 ? null : prevFingerprint,
                        allowAutoRelocate: true,
                        context: game === 1 ? "initial board check" : "start of next game",
                        signal
                    });

                    if (!initial || signal?.aborted) break;
                    activeCalibration = initial.calibration;
                    boardRect = initial.boardRect;
                    prevFingerprint = initial.fingerprint;
                } else {
                    const snap = await captureScreenBuffer();
                    const ensured = await ensureActiveBoardRect(snap, activeCalibration, boardRect, {
                        persist: true,
                        label: "initial board check"
                    });
                    if (!ensured.found) {
                        await saveDebugScreenshot(snap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            "Could not find an active Sudoku board on screen. Ensure the game is visible " +
                            "(not minimized or covered), or run `node calibrate.js` to recalibrate."
                        );
                    }
                    activeCalibration = ensured.calibration;
                    boardRect = ensured.boardRect;
                    prevFingerprint = await computeBoardFingerprint(snap, boardRect);
                }
            }

            const afterInitBoardAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.initialBoardCheckMs = afterInitBoardAt - gameStartAt;
            }

            let solved;
            for (let attempt = 1; attempt <= 2; attempt++) {
                if (currentGame) currentGame.solveAttempts = attempt;
                try {
                    solved = await solvePuzzle({ game, attempt, signal });
                    break;
                } catch (err) {
                    if (signal?.aborted || attempt === 2 || dryRun) {
                        if (!signal?.aborted && !dryRun) {
                            const snap = await captureScreenBuffer();
                            await saveDebugScreenshot(snap, DEBUG_SCAN_FAIL_FILE);
                        }
                        throw err;
                    }

                    console.warn(
                        `Solve attempt ${attempt} failed (${err.message}). ` +
                        "Verifying board and retrying once..."
                    );

                    await sleep(1000, signal);
                    await assertGameWindowOpen(activeCalibration);

                    const retrySnap = await captureScreenBuffer();
                    const retryState = await classifyScreen(retrySnap, activeCalibration, boardRect);
                    if (retryState.state !== "board") {
                        await saveDebugScreenshot(retrySnap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            `Cannot retry scan: screen is now "${retryState.state}".`
                        );
                    }
                }
            }

            if (signal?.aborted) break;

            const afterSolveAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.solveMs = afterSolveAt - afterInitBoardAt;
            }

            console.log("\nBrowser closed. Preparing to enter the solution...");
            if (!dryRun) {
                await sleep(timing.afterBrowserCloseMs, signal);
                if (signal?.aborted) break;

                await assertGameWindowOpen(activeCalibration);
                if (hasVisualSafety) {
                    const postClose = await waitForBoardVisible({
                        calibration: activeCalibration,
                        boardRect,
                        timeoutMs: timing.postCloseBoardTimeoutMs ?? 8000,
                        pollMs: timing.postCloseBoardPollMs ?? 300,
                        consecutiveNeeded: 1,
                        allowAutoRelocate: true,
                        context: "after browser close",
                        signal
                    });
                    if (!postClose || signal?.aborted) break;
                    activeCalibration = postClose.calibration;
                    boardRect = postClose.boardRect;
                }
            }

            const afterPostCloseAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.postCloseCheckMs = afterPostCloseAt - afterSolveAt;
            }

            const onSafetyCheck = hasVisualSafety
                ? async ({ remaining }) => {
                      await assertGameWindowOpen(activeCalibration);
                      let snap = await captureScreenBuffer();
                      let classified = await classifyScreen(snap, activeCalibration, boardRect);

                      if (classified.state === "unknown") {
                          await sleep(350, signal);
                          if (signal?.aborted) return "continue";
                          snap = await captureScreenBuffer();
                          classified = await classifyScreen(snap, activeCalibration, boardRect);
                      }

                      if (classified.state === "board") {
                          return "continue";
                      }

                      if (classified.state === "completion" && remaining <= 2) {
                          return "complete";
                      }

                      await saveDebugScreenshot(snap, DEBUG_UNEXPECTED_FILE);
                      throw new Error(
                          `Safety stop: unexpected screen state "${classified.state}" ` +
                          `with ${remaining} cell(s) remaining.`
                      );
                  }
                : null;

            const entryResult = await enterSolution(
                solved.original,
                solved.solution,
                {
                    mode,
                    dryRun,
                    stopKey,
                    signal,
                    boardRect,
                    focusDelayMs: game === 1 ? focusDelayMs : Math.min(focusDelayMs, 800),
                    safetyCheckEvery: hasVisualSafety ? timing.safetyCheckEveryCells : 0,
                    onSafetyCheck,
                    ...activeDelays
                }
            );

            const afterEntryAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.entryMs = afterEntryAt - afterPostCloseAt;
                currentGame.cellsToEnter = entryResult.total || 0;
                currentGame.cellsEntered = entryResult.entered || 0;
                currentGame.completedEarly = Boolean(entryResult.completedEarly);
            }

            if (dryRun) {
                console.log("\nDry run mode: stopping after 1 preview.");
                break;
            }

            if (entryResult.aborted || signal?.aborted) break;

            if (!farming) {
                completedCount++;
                break;
            }

            const repairTracker = createRepairTracker();
            let done;
            try {
                done = await waitForCompletionOrRepair({
                    calibration: activeCalibration,
                    boardRect,
                    queue: entryResult.queue,
                    solution: solved.solution,
                    timing,
                    repairDelays,
                    skipAnimations: shouldSkipAnimations,
                    skipInitialAnimation: !entryResult.completedEarly,
                    repairTracker,
                    signal
                });
            } finally {
                if (currentGame) {
                    const afterWaitAt = Date.now();
                    currentGame.intervalsMs.completionWaitMs = afterWaitAt - afterEntryAt;
                    currentGame.intervalsMs.repairMs = repairTracker.repairMs;
                    currentGame.repairRounds = repairTracker.repairRounds;
                    currentGame.missedCells = Array.from(
                        repairTracker.missedByIndex.values()
                    );
                }
            }

            if (!done || signal?.aborted) break;

            const afterCompletionAt = Date.now();
            if (currentGame) {
                currentGame.completed = true;
                currentGame.solveToCompleteMs = afterCompletionAt - gameStartAt;
                currentGame.puzzleTotalMs = afterCompletionAt - gameStartAt;
                currentGame.endedAt = new Date(afterCompletionAt).toISOString();
            }

            if (done.repairsDone > 0) totalRepairedGames++;

            completedCount++;
            console.log(`Progress: ${completedCount}/${targetCount} completed.`);

            if (completedCount >= targetCount || signal?.aborted) break;

            await sleep(timing.afterCompletionSettleMs, signal);
            if (signal?.aborted) break;

            const afterSettleAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.completionSettleMs = afterSettleAt - afterCompletionAt;
            }

            await assertGameWindowOpen(activeCalibration);
            const ready = await waitForCompletionScreen({
                calibration: activeCalibration,
                timeoutMs: 4000,
                pollMs: timing.completionPollMs,
                signal
            });

            if (!ready || signal?.aborted) break;

            const afterRecheckAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.completionRecheckMs = afterRecheckAt - afterSettleAt;
            }

            const { centerX, centerY } = ready.detection.playAgain;
            console.log(`Clicking Play Again at (${centerX}, ${centerY})...`);
            await clickScreenPoint(centerX, centerY, { signal });

            if (shouldSkipAnimations) {
                await clickToSkipAnimation({
                    calibration: activeCalibration,
                    boardRect,
                    initialDelayMs: timing.playAgainSkipDelayMs,
                    clicks: timing.playAgainSkipClicks,
                    clickGapMs: timing.playAgainSkipClickGapMs,
                    afterDelayMs: 0,
                    label: "Play Again animation",
                    signal
                });
            }

            if (signal?.aborted) break;
            const afterPlayAgainSkipAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.playAgainClickAndSkipMs =
                    afterPlayAgainSkipAt - afterRecheckAt;
            }

            const nextBoard = await waitForNewBoardAfterPlayAgain({
                calibration: activeCalibration,
                boardRect,
                prevFingerprint,
                timing,
                skipAnimations: shouldSkipAnimations,
                signal
            });

            if (!nextBoard || signal?.aborted) break;
            activeCalibration = nextBoard.calibration;
            boardRect = nextBoard.boardRect;

            const afterNextBoardAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.nextBoardWaitMs =
                    afterNextBoardAt - afterPlayAgainSkipAt;
            }

            console.log(
                `Next puzzle detected in ${nextBoard.elapsedMs} ms ` +
                `(board diff=${nextBoard.diff.toFixed(2)}).`
            );

            await sleep(
                timing.afterNewBoardSettleMs + timing.betweenGamesDelayMs,
                signal
            );

            if (signal?.aborted) break;
            const nextGameStartAt = Date.now();
            if (currentGame) {
                currentGame.intervalsMs.nextBoardSettleMs = nextGameStartAt - afterNextBoardAt;
                currentGame.intervalsMs.resetToNextStartMs = nextGameStartAt - afterCompletionAt;
                currentGame.hasNextPuzzleStart = true;
                currentGame.puzzleTotalMs = nextGameStartAt - gameStartAt;
                currentGame.endedAt = new Date(nextGameStartAt).toISOString();
            }
        }
    } catch (err) {
        runError = err;
        logSession.recordErrorToFile(err);
        throw err;
    } finally {
        watcher?.stop();

        const totalRuntime = formatDuration(logSession.getElapsedMs());

        if (runStats && runStats.games.length > 0) {
            const stopReason = completedCount >= targetCount
                ? "completed"
                : runError
                    ? "error"
                    : signal?.aborted
                        ? "aborted"
                        : "stopped_early";

            try {
                const saved = recordFarmRun(runStats, {
                    completedCount,
                    stopReason,
                    errorMessage: runError ? runError.message : null
                });
                printRunSummary(saved);
            } catch (statsErr) {
                console.warn(`Warning: failed to save farm stats (${statsErr.message}).`);
            }
        }

        if (!dryRun && targetCount > 1) {
            const repairNote = totalRepairedGames > 0
                ? ` (repaired missing cells in ${totalRepairedGames} game(s))`
                : "";
            logFooter(
                `Farm session ended: ${completedCount}/${targetCount} completed${repairNote} | ` +
                `Total runtime: ${totalRuntime}`
            );
        }

        if (logSession.filePath) {
            console.log(`Saved farm log to: ${logSession.filePath}`);
        }

        logSession.close();
    }
}

module.exports = {
    runFarmLoop
};