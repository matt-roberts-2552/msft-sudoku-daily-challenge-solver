const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");
const CALIBRATION_DIR = path.join(ROOT_DIR, "calibration");

module.exports = {
    ROOT_DIR,
    CALIBRATION_DIR,
    CROP_FILE: path.join(ROOT_DIR, "sudoku-crop.png"),
    CONTRAST_FILE: path.join(ROOT_DIR, "sudoku-contrast.png"),
    CLEAN_FILE: path.join(ROOT_DIR, "sudoku-clean.png"),
    PROFILE_DIR: path.join(ROOT_DIR, "chrome-sudoku-profile"),
    CALIBRATION_FILE: path.join(ROOT_DIR, "calibration.json"),
    DEBUG_UNEXPECTED_FILE: path.join(ROOT_DIR, "debug-unexpected.png"),
    DEBUG_SCAN_FAIL_FILE: path.join(ROOT_DIR, "debug-scan-fail.png")
};