const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const { BOARD } = require("../config");
const { CROP_FILE, CONTRAST_FILE } = require("./paths");

async function captureBoard(outputFile = CROP_FILE) {
    const screen = await screenshot({ format: "png" });

    await sharp(screen)
        .extract({
            left: BOARD.left,
            top: BOARD.top,
            width: BOARD.width,
            height: BOARD.height
        })
        .png()
        .toFile(outputFile);

    console.log("Saved cropped screenshot:", outputFile);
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
