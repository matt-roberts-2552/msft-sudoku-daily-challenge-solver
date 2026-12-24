const fs = require("fs");
const path = require("path");

const DEFAULTS_FILE = path.join(__dirname, "..", "defaults.json");

function assertPlainObject(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`Invalid defaults.json: expected object at "${label}".`);
    }
}

function loadDefaults() {
    if (!fs.existsSync(DEFAULTS_FILE)) {
        throw new Error(
            `Missing ${DEFAULTS_FILE}. Restore defaults.json from the repository.`
        );
    }

    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(DEFAULTS_FILE, "utf8"));
    } catch (err) {
        throw new Error(`Failed to parse defaults.json: ${err.message}`);
    }

    assertPlainObject(raw?.farming, "farming");
    assertPlainObject(raw.farming.timing, "farming.timing");
    assertPlainObject(raw.farming.cellDetection, "farming.cellDetection");
    assertPlainObject(raw?.daily, "daily");
    assertPlainObject(raw.daily.timing, "daily.timing");
    assertPlainObject(raw.daily.modeThresholds, "daily.modeThresholds");
    assertPlainObject(raw.daily.repairDelays, "daily.repairDelays");
    assertPlainObject(raw.daily.requirementThresholds, "daily.requirementThresholds");

    return raw;
}

const DEFAULTS = loadDefaults();
const FARMING_DEFAULTS = DEFAULTS.farming;
const DAILY_DEFAULTS = DEFAULTS.daily;

module.exports = {
    DEFAULTS_FILE,
    DEFAULTS,
    FARMING_DEFAULTS,
    DAILY_DEFAULTS
};