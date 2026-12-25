const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const { CROP_FILE, CONTRAST_FILE } = require("./paths");
const { resolveBoardRect, ensureActiveBoardRect } = require("./screen");

async function captureBoard(outputFile = CROP_FILE, boardRect = null, options = {}) {
    const {
        autoDetect = true,
        persist = true,
        requireVisible = true,
        calibration = null
    } = options || {};

    const screen = await screenshot({ format: "png" });
    let activeRect = boardRect || resolveBoardRect(calibration);

    if (autoDetect) {
        const ensured = await ensureActiveBoardRect(screen, calibration, activeRect, {
            persist,
            label: "board capture"
        });

        if (!ensured.found) {
            if (requireVisible) {
                throw new Error(
                    "Could not find the Sudoku board on screen. Ensure the game board is visible " +
                    "(not minimized or covered), or run `node calibrate.js` to recalibrate."
                );
            }
            console.warn(
                "Warning: Sudoku board not confidently detected; cropping last known coordinates."
            );
        } else {
            activeRect = ensured.boardRect;
        }
    }

    await sharp(screen)
        .extract({
            left: activeRect.left,
            top: activeRect.top,
            width: activeRect.width,
            height: activeRect.height
        })
        .png()
        .toFile(outputFile);

    console.log("Saved cropped screenshot:", outputFile);
    return activeRect;
}

async function createContrastImage({
    inputFile = CROP_FILE,
    outputFile = CONTRAST_FILE,
    multiplier,
    offset
}) {
    await sharp(inputFile)
        .greyscale()
        .normalize()
        .linear(multiplier, offset)
        .png()
        .toFile(outputFile);

    console.log("Saved contrast image:", outputFile);
}

module.exports = {
    captureBoard,
    createContrastImage
};