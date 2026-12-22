const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");

module.exports = {
    ROOT_DIR,
    CROP_FILE: path.join(ROOT_DIR, "sudoku-crop.png"),
    CONTRAST_FILE: path.join(ROOT_DIR, "sudoku-contrast.png"),
    CLEAN_FILE: path.join(ROOT_DIR, "sudoku-clean.png"),
    PROFILE_DIR: path.join(ROOT_DIR, "chrome-sudoku-profile")
};
