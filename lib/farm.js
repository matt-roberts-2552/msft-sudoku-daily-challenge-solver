const { BOARD, SKIP_ANIMATIONS = true } = require("../config");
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
    isBoardVisible,
    findEmptyCells,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen
} = require("./screen");

// Used only on the rare retry when a missed cell is re-entered.
const DEFAULT_REPAIR_DELAYS = {
    moveDelayMs: 50,
    clickHoldMs: 50,
    clickToTypeDelayMs: 160,
    keyPressDelayMs: 110,
    cellDelayMs: 180
};

function resolveFarmDelays(delays = {}) {
    return {
        moveDelayMs: delays.moveDelayMs ?? 0,
        clickHoldMs: delays.clickHoldMs ?? 0,
        clickToTypeDelayMs: delays.clickToTypeDelayMs ?? 100,
        keyPressDelayMs: delays.keyPressDelayMs ?? 80,
        cellDelayMs: delays.cellDelayMs ?? 100
    };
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
    signal
}) {
    const start = Date.now();
    let streak = 0;
    let sawCompletionClear = !requireTransition;
    let lastScreen = null;
    let lastState = "unknown";

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, calibration, boardRect);
        lastState = classified.state;

        if (classified.state !== "completion") {
            sawCompletionClear = true;
        }

        if (classified.state === "board" && sawCompletionClear) {
            const fp = await computeBoardFingerprint(lastScreen, boardRect);
            const diff = prevFingerprint ? boardDifference(prevFingerprint, fp) : Infinity;

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= consecutiveNeeded) {
                    return { screenBuffer: lastScreen, fingerprint: fp, diff };
                }
            } else {
                streak = 0;
                console.log(
                    `Board still matches previous puzzle (diff=${diff.toFixed(2)}); waiting...`
                );
            }
        } else {
            streak = 0;
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timeoutMs} ms waiting for an active Sudoku board ` +
        `(last screen state: ${lastState}).`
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
    signal
}) {
    const maxAttempts = Math.max(0, timing.repairMaxAttempts ?? 3);
    const maxMissing = Math.max(1, timing.repairMaxMissingCells ?? 10);
    const initialRepairWaitMs = Math.max(1000, timing.repairCheckWaitMs ?? 2200);
    const checkWindowMs = Math.max(2000, timing.completionPollMs * 5);

    let totalRepairsDone = 0;
    let remainingFinalTimeoutMs = timing.completionTimeoutMs;
    let lastReason = "";
    let lastReasonLogAt = 0;
    let loggedFallback = false;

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
                    return {
                        screenBuffer: lastScreen,
                        detection: classified.completion,
                        repairsDone: totalRepairsDone
                    };
                }
            } else {
                completionStreak = 0;

                if (classified.state === "unknown") {
                    const reason =
                        classified.completion?.reason ||
                        "Completion screen not detected.";
                    const now = Date.now();
                    if (reason !== lastReason || now - lastReasonLogAt >= 2000) {
                        console.log(`Waiting for completion screen: ${reason}`);
                        lastReason = reason;
                        lastReasonLogAt = now;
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

            for (const cell of lastMissing) {
                if (signal?.aborted) return null;
                const digit = solution[cell.index];
                console.log(`  Re-entering C${cell.col + 1}R${cell.row + 1} -> ${digit}`);
                await typeDigitAtCell(cell.row, cell.col, digit, {
                    ...repairDelays,
                    signal
                });
            }

            remainingFinalTimeoutMs = timing.completionTimeoutMs;
            if (skipAnimations) {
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
    let lastScreen = null;
    let lastState = "unknown";

    while (Date.now() - start <= timing.newBoardTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, calibration, boardRect);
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
                    calibration,
                    boardRect,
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
            const fp = await computeBoardFingerprint(lastScreen, boardRect);
            const diff = boardDifference(prevFingerprint, fp);

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= 2) {
                    return {
                        screenBuffer: lastScreen,
                        fingerprint: fp,
                        diff,
                        elapsedMs: Date.now() - start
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
        }

        await sleep(timing.newBoardPollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timing.newBoardTimeoutMs} ms waiting for the next puzzle ` +
        `after clicking Play Again (last screen state: ${lastState}).`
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
        await solvePuzzle({ game: 1, attempt: 1, signal: null });
        console.log("\nSolve-only mode selected. No digits were entered.");
        return;
    }

    const farming = targetCount > 1 && !dryRun;
    const calibration = loadCalibration({ required: farming });
    const timing = calibration?.timing || DEFAULT_TIMING;
    const boardRect = calibration?.boardRect || BOARD;
    const hasVisualSafety = Boolean(calibration?.banner && calibration?.playAgain);
    const activeDelays = farming ? (farmDelays || resolveFarmDelays(delays)) : delays;
    const shouldSkipAnimations = Boolean(skipAnimations);

    const watcher = dryRun ? null : createExitWatcher(stopKey);
    const signal = watcher?.signal || null;

    let completedCount = 0;
    let totalRepairedGames = 0;
    let prevFingerprint = null;

    try {
        for (let game = 1; game <= targetCount; game++) {
            if (signal?.aborted) break;

            if (targetCount > 1) {
                console.log(`\n========== ${gameName} Game ${game}/${targetCount} ==========`);
            }

            if (!dryRun) {
                await assertGameWindowOpen(calibration);

                if (hasVisualSafety) {
                    const initial = await waitForBoardVisible({
                        calibration,
                        boardRect,
                        timeoutMs: game === 1 ? 5000 : timing.newBoardTimeoutMs,
                        pollMs: timing.newBoardPollMs,
                        consecutiveNeeded: game === 1 ? 1 : 2,
                        prevFingerprint: game === 1 ? null : prevFingerprint,
                        signal
                    });

                    if (!initial || signal?.aborted) break;
                    prevFingerprint = initial.fingerprint;
                } else {
                    const snap = await captureScreenBuffer();
                    const check = await isBoardVisible(snap, boardRect);
                    if (!check.visible) {
                        await saveDebugScreenshot(snap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            "Active Sudoku board not visible at configured BOARD coordinates " +
                            `(lines: ${check.verticalLines}V/${check.horizontalLines}H).`
                        );
                    }
                    prevFingerprint = await computeBoardFingerprint(snap, boardRect);
                }
            }

            let solved;
            for (let attempt = 1; attempt <= 2; attempt++) {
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
                    await assertGameWindowOpen(calibration);

                    const retrySnap = await captureScreenBuffer();
                    const retryState = await classifyScreen(retrySnap, calibration, boardRect);
                    if (retryState.state !== "board") {
                        await saveDebugScreenshot(retrySnap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            `Cannot retry scan: screen is now "${retryState.state}".`
                        );
                    }
                }
            }

            if (signal?.aborted) break;

            console.log("\nBrowser closed. Preparing to enter the solution...");
            if (!dryRun) {
                await sleep(timing.afterBrowserCloseMs, signal);
                if (signal?.aborted) break;

                await assertGameWindowOpen(calibration);
                if (hasVisualSafety) {
                    await waitForBoardVisible({
                        calibration,
                        boardRect,
                        timeoutMs: 3000,
                        pollMs: 300,
                        consecutiveNeeded: 1,
                        signal
                    });
                }
            }

            const onSafetyCheck = hasVisualSafety
                ? async ({ remaining }) => {
                      await assertGameWindowOpen(calibration);
                      let snap = await captureScreenBuffer();
                      let classified = await classifyScreen(snap, calibration, boardRect);

                      if (classified.state === "unknown") {
                          await sleep(350, signal);
                          if (signal?.aborted) return "continue";
                          snap = await captureScreenBuffer();
                          classified = await classifyScreen(snap, calibration, boardRect);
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
                    focusDelayMs: game === 1 ? focusDelayMs : Math.min(focusDelayMs, 800),
                    safetyCheckEvery: hasVisualSafety ? timing.safetyCheckEveryCells : 0,
                    onSafetyCheck,
                    ...activeDelays
                }
            );

            if (dryRun) {
                console.log("\nDry run mode: stopping after 1 preview.");
                break;
            }

            if (entryResult.aborted || signal?.aborted) break;

            if (!farming) {
                completedCount++;
                break;
            }

            const done = await waitForCompletionOrRepair({
                calibration,
                boardRect,
                queue: entryResult.queue,
                solution: solved.solution,
                timing,
                repairDelays,
                skipAnimations: shouldSkipAnimations,
                skipInitialAnimation: !entryResult.completedEarly,
                signal
            });

            if (!done || signal?.aborted) break;
            if (done.repairsDone > 0) totalRepairedGames++;

            completedCount++;
            console.log(`Progress: ${completedCount}/${targetCount} completed.`);

            if (completedCount >= targetCount || signal?.aborted) break;

            await sleep(timing.afterCompletionSettleMs, signal);
            if (signal?.aborted) break;

            await assertGameWindowOpen(calibration);
            const ready = await waitForCompletionScreen({
                calibration,
                timeoutMs: 4000,
                pollMs: timing.completionPollMs,
                signal
            });

            if (!ready || signal?.aborted) break;

            const { centerX, centerY } = ready.detection.playAgain;
            console.log(`Clicking Play Again at (${centerX}, ${centerY})...`);
            await clickScreenPoint(centerX, centerY, { signal });

            if (shouldSkipAnimations) {
                await clickToSkipAnimation({
                    calibration,
                    boardRect,
                    initialDelayMs: timing.playAgainSkipDelayMs,
                    clicks: timing.playAgainSkipClicks,
                    clickGapMs: timing.playAgainSkipClickGapMs,
                    afterDelayMs: 0,
                    label: "Play Again animation",
                    signal
                });
            }

            const nextBoard = await waitForNewBoardAfterPlayAgain({
                calibration,
                boardRect,
                prevFingerprint,
                timing,
                skipAnimations: shouldSkipAnimations,
                signal
            });

            if (!nextBoard || signal?.aborted) break;

            console.log(
                `Next puzzle detected in ${nextBoard.elapsedMs} ms ` +
                `(board diff=${nextBoard.diff.toFixed(2)}).`
            );
            prevFingerprint = nextBoard.fingerprint;

            await sleep(
                timing.afterNewBoardSettleMs + timing.betweenGamesDelayMs,
                signal
            );
        }
    } finally {
        watcher?.stop();
    }

    if (!dryRun && targetCount > 1) {
        const repairNote = totalRepairedGames > 0
            ? ` (repaired missing cells in ${totalRepairedGames} game(s))`
            : "";
        console.log(`\nFarm session ended: ${completedCount}/${targetCount} completed${repairNote}.`);
    }
}

module.exports = {
    runFarmLoop
};