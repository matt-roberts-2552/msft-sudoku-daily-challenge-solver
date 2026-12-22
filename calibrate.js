const fs = require("fs");
const path = require("path");
const readline = require("readline");
const robot = require("robotjs");
const sharp = require("sharp");
const { BOARD } = require("./config");
const { CALIBRATION_DIR, CALIBRATION_FILE } = require("./lib/paths");
const {
    DEFAULT_TIMING,
    captureScreenBuffer,
    getImageSize,
    clampRect,
    isGameWindowOpen,
    isBoardVisible,
    findCompletionElementsInScreen,
    saveCalibration,
    renderCalibrationOverlay
} = require("./lib/screen");
const { sleep, clickScreenPoint } = require("./lib/input");

function createPrompter() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return {
        ask: q =>
            new Promise(resolve => {
                rl.question(q, ans => resolve(ans.trim()));
            }),
        close: () => rl.close()
    };
}

async function saveCrop(screenBuffer, rect, filename) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const safe = clampRect(rect, imgW, imgH);
    const out = path.join(CALIBRATION_DIR, filename);

    await sharp(screenBuffer)
        .extract(safe)
        .png()
        .toFile(out);

    console.log(`Saved ${out} (${safe.left}, ${safe.top}, ${safe.width}x${safe.height})`);
    return safe;
}

async function promptBoxByMouse(ask, label) {
    await ask(`Hover mouse over the TOP-LEFT corner of ${label}, then press Enter: `);
    const p1 = robot.getMousePos();
    await ask(`Hover mouse over the BOTTOM-RIGHT corner of ${label}, then press Enter: `);
    const p2 = robot.getMousePos();

    const left = Math.min(p1.x, p2.x);
    const top = Math.min(p1.y, p2.y);
    const width = Math.max(10, Math.abs(p2.x - p1.x));
    const height = Math.max(10, Math.abs(p2.y - p1.y));

    return {
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        centerX: Math.round(left + width / 2),
        centerY: Math.round(top + height / 2)
    };
}

async function promptTimingMs(ask, label, fallback) {
    const ans = await ask(`  ${label} [${fallback} ms]: `);
    if (ans === "") return fallback;
    const val = Number(ans);
    if (!Number.isFinite(val) || val < 0) {
        console.log(`  Invalid value "${ans}", keeping ${fallback} ms.`);
        return fallback;
    }
    return Math.round(val);
}

async function main() {
    fs.mkdirSync(CALIBRATION_DIR, { recursive: true });
    const { ask, close } = createPrompter();

    try {
        console.log("=== Microsoft Sudoku Farming Calibration ===\n");

        // 1. Verify OS window check and active board crop
        await ask("Step 1: Open an active Sudoku board in Microsoft Sudoku, then press Enter: ");
        const boardScreen = await captureScreenBuffer();
        const { width: imgW, height: imgH } = await getImageSize(boardScreen);

        const windowTitle = "Microsoft Sudoku";
        const winStatus = await isGameWindowOpen(windowTitle);
        let windowCheckEnabled = true;

        if (winStatus.open) {
            console.log(`Window check OK ("${windowTitle}" detected).`);
        } else {
            console.log(`Window check could not find "${windowTitle}".`);
            const disable = (
                await ask("Disable OS title check and rely on visual detection only? [Y/n]: ")
            ).toLowerCase();
            windowCheckEnabled = disable === "n" || disable === "no";
        }

        const boardCheck = await isBoardVisible(boardScreen, BOARD);
        console.log(
            `Board line check: visible=${boardCheck.visible} ` +
            `(${boardCheck.verticalLines}V/${boardCheck.horizontalLines}H lines, ` +
            `contrast=${boardCheck.contrast})`
        );
        await saveCrop(boardScreen, BOARD, "calibrate-board.png");

        // Search box covering the whole game window around BOARD
        const defaultWindowRect = clampRect(
            {
                left: BOARD.left - 120,
                top: BOARD.top - 300,
                width: BOARD.width + 240,
                height: BOARD.height + 520
            },
            imgW,
            imgH
        );

        const customWin = (
            await ask(
                "Use auto search region around BOARD for the game window? [Y/n]: "
            )
        ).toLowerCase();

        const windowRect =
            customWin === "n" || customWin === "no"
                ? await promptBoxByMouse(ask, "the Microsoft Sudoku window")
                : defaultWindowRect;

        await saveCrop(boardScreen, windowRect, "calibrate-window-board.png");

        // 2. Capture completion screen & detect button + banner
        await ask(
            "\nStep 2: Finish a puzzle so the Congratulations / Done / Play Again " +
            "screen is visible, then press Enter: "
        );
        const compScreen = await captureScreenBuffer();
        await saveCrop(compScreen, windowRect, "calibrate-window-completion.png");

        let detected = await findCompletionElementsInScreen(compScreen, windowRect);

        if (detected) {
            console.log("\nAuto-detected completion screen elements:");
            console.log("  Banner (blue):     ", detected.banner);
            console.log("  Done (cyan):       ", detected.done || "not found (optional)");
            console.log("  Play Again (orange):", detected.playAgain);
        } else {
            console.log("\nCould not auto-detect all completion screen elements.");
            const useManual = (
                await ask("Capture Banner and Play Again manually with mouse hover? [Y/n]: ")
            ).toLowerCase();

            if (useManual === "n" || useManual === "no") {
                throw new Error("Calibration cancelled — completion elements not detected.");
            }

            const banner = await promptBoxByMouse(ask, 'the blue "Congratulations!" banner');
            const done = await promptBoxByMouse(ask, 'the blue "Done" button');
            const playAgain = await promptBoxByMouse(ask, 'the orange "Play Again" button');
            detected = { banner, done, playAgain };
        }

        await saveCrop(compScreen, detected.banner, "calibrate-banner.png");
        if (detected.done) {
            await saveCrop(compScreen, detected.done, "calibrate-done.png");
        }
        await saveCrop(compScreen, detected.playAgain, "calibrate-play-again.png");

        const overlayPath = path.join(CALIBRATION_DIR, "calibrate-overlay.png");
        await renderCalibrationOverlay(
            compScreen,
            windowRect,
            [
                { rect: detected.banner, color: "#0088ff" },
                { rect: detected.done, color: "#00ffff" },
                { rect: detected.playAgain, color: "#ff8800" }
            ],
            overlayPath
        );
        console.log(
            `\nSaved visual overlay: ${overlayPath}\n` +
            "  (blue = Congratulations banner, cyan = Done, orange = Play Again)"
        );

        const looksRight = (
            await ask("Open the cropped images to check. Do the boxes look correct? [Y/n]: ")
        ).toLowerCase();

        if (looksRight === "n" || looksRight === "no") {
            const banner = await promptBoxByMouse(ask, 'the blue "Congratulations!" banner');
            const done = await promptBoxByMouse(ask, 'the blue "Done" button');
            const playAgain = await promptBoxByMouse(ask, 'the orange "Play Again" button');
            detected = { banner, done, playAgain };

            await saveCrop(compScreen, detected.banner, "calibrate-banner.png");
            await saveCrop(compScreen, detected.done, "calibrate-done.png");
            await saveCrop(compScreen, detected.playAgain, "calibrate-play-again.png");
        }

        // 3. Measure transition timing by test-clicking Play Again
        const timing = { ...DEFAULT_TIMING };
        const runTimingTest = (
            await ask(
                "\nStep 3: Click Play Again now to measure new-board load timing? [Y/n]: "
            )
        ).toLowerCase();

        if (runTimingTest !== "n" && runTimingTest !== "no") {
            console.log(
                `Clicking Play Again at (${detected.playAgain.centerX}, ${detected.playAgain.centerY})...`
            );
            const t0 = Date.now();
            await clickScreenPoint(
                detected.playAgain.centerX,
                detected.playAgain.centerY
            );

            let streak = 0;
            let loadedScreen = null;
            let elapsed = 0;

            while (Date.now() - t0 <= 20000) {
                await sleep(250);
                const snap = await captureScreenBuffer();
                const check = await isBoardVisible(snap, BOARD);

                if (check.visible) {
                    streak++;
                    if (streak >= 2) {
                        elapsed = Date.now() - t0;
                        loadedScreen = snap;
                        break;
                    }
                } else {
                    streak = 0;
                }
            }

            if (loadedScreen) {
                console.log(`New board detected in ${elapsed} ms.`);
                await saveCrop(loadedScreen, BOARD, "calibrate-after-play-again.png");
                timing.newBoardTimeoutMs = Math.max(12000, elapsed * 3);
                timing.afterNewBoardSettleMs = Math.min(
                    2500,
                    Math.max(600, Math.round(elapsed * 0.35))
                );
            } else {
                console.log(
                    "Warning: did not detect the new board within 20s; keeping default timings."
                );
            }
        }

        console.log("\nAdjust timings (press Enter to keep each value):");
        timing.afterBrowserCloseMs = await promptTimingMs(
            ask,
            "Wait after Chrome closes before checking game",
            timing.afterBrowserCloseMs
        );
        timing.afterLastDigitWaitMs = await promptTimingMs(
            ask,
            "Wait after final digit before polling completion",
            timing.afterLastDigitWaitMs
        );
        timing.completionTimeoutMs = await promptTimingMs(
            ask,
            "Max wait for completion screen",
            timing.completionTimeoutMs
        );
        timing.afterCompletionSettleMs = await promptTimingMs(
            ask,
            "Settle delay before clicking Play Again",
            timing.afterCompletionSettleMs
        );
        timing.newBoardTimeoutMs = await promptTimingMs(
            ask,
            "Max wait for new board after Play Again",
            timing.newBoardTimeoutMs
        );
        timing.afterNewBoardSettleMs = await promptTimingMs(
            ask,
            "Settle delay after new board appears before scanning",
            timing.afterNewBoardSettleMs
        );
        timing.betweenGamesDelayMs = await promptTimingMs(
            ask,
            "Extra pause between consecutive games",
            timing.betweenGamesDelayMs
        );

        const data = {
            calibratedAt: new Date().toISOString(),
            windowTitle,
            windowCheckEnabled,
            windowRect,
            boardRect: { ...BOARD },
            banner: detected.banner,
            done: detected.done || null,
            playAgain: detected.playAgain,
            baselines: {
                bannerFillRatio: detected.banner.fillRatio || 0.7,
                doneFillRatio: detected.done?.fillRatio || 0.6,
                playAgainFillRatio: detected.playAgain.fillRatio || 0.6
            },
            timing
        };

        saveCalibration(data);
        console.log(`\nSaved calibration to: ${CALIBRATION_FILE}`);
        console.log("You can now run `node classic.js` or `node irregular.js` with >1 completion.");
    } finally {
        close();
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});