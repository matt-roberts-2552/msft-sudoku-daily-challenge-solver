# Microsoft Sudoku Achievement Solver

A collection of Node.js scripts designed to automate **Daily Challenges**, **achievements**, and **repeated puzzle farming** in **Microsoft Sudoku for Windows**.

The scripts locate your Sudoku board, capture and clean up a screenshot, scan the puzzle via a temporary Chrome window, solve it, and automatically enter the solution for you—advancing through consecutive puzzles or an entire month of Daily Challenges with minimal babysitting.

## Completion Time Estimates

- **Daily Challenges** — ~4 hours total for all monthly medal achievements:
  - **Diamond** (full month) — 1 medal × ~35 min
  - **Gold** — 7 medals × ~23 min each *(~2 hr 41 min)*
  - **Silver** — 2 medals × ~13 min each *(~26 min)*
  - **Bronze** — 2 medals × ~5 min each *(~10 min)*
- **500 Puzzles Completed** — <4 hours total (~30 sec per Easy Classic puzzle in farming mode). Will be less than 500 since you should complete the miscellaneous other achievements first.
- **Other Achievements** — ~1-2 hours total (These involve changing various settings and doing a limited number of puzzles in each category and difficulty level)

## Features

- **Full-Month & Medal-Target Daily Challenge Automation** — `daily-challenge.js` navigates the Daily Challenges Calendar tab, selects incomplete dates through today, detects each board's mode live, reads its completion requirement, solves and enters only the needed cells, skips animations, and chains puzzles via the **Play** button. You can run the full month or stop automatically after hitting a **Bronze**, **Silver**, or **Gold** medal target.
- **Classic Sudoku** — `classic.js` solves standard puzzles. Supports farming runs and solutions for the following achievements: `Lucky 7's`, `X Marks the Spot`, `Four Corners`, and `Order Matters`. Achievements do require the user to verify that the given puzzle is actually valid for the selected achievement.
- **Irregular Sudoku** — `irregular.js` solves irregular puzzles. Supports farming runs and solutions for the same achievements as classic. Uses automatic region-wall detection to identify the randomly placed irregular regions.
- **Ice Breaker Sudoku** — `ice.js` solves ice breaker puzzles. Uses automatic ice block health detection, plans optimal ice-clearing moves, tracks shattered cells live during entry, and supports solutions for the following achievement: `Ice Destroyer`. Achievements do require the user to verify that the given puzzle is actually valid for the selected achievement.
- **Targeted Daily Challenge Requirement Parsing** — Reads the top grey requirement pill bar (`columns`, `rows`, `blocks`, `regions`, including green in-progress text), prioritizes groups with the fewest empty cells remaining, and stops early as soon as the puzzle completes.
- **Interactive Calibration & Automatic Board Alignment** — Dedicated calibration scripts (`calibrate.js` and `calibrate-daily.js`) map your board, completion screen, and Daily Challenge menu automatically and save visual overlay screenshots so you can verify everything lines up. During runs, the solver automatically snaps to the board's outer border and guards against false matches on other windows (like your terminal).
- **Automatic Recovery & Safety Controls** — Handles missed cells during fast auto-entry, retries failed Daily Challenges automatically, aborts safely if the game window closes, saves debug screenshots on unexpected states, and logs session progress/stats.
- **Persistent Browser Profile (Ad Blocker Support)** — Keeps a local Chrome profile for scanning so you can install an ad blocker once and reuse it across runs without interruptions.
- **Solve-Only & Instant Abort** — Includes solve-only (`n`) mode on individual solvers and a global **`Escape`** hotkey to stop automation cleanly at any time.

## Requirements

- [Microsoft Sudoku](https://apps.microsoft.com/detail/9wzdncrfhv60) — Windows desktop version (emulators such as BlueStacks are not supported)
- [Node.js](https://nodejs.org/)
- Project dependencies installed via `npm install` (including `sharp` and `playwright`)
- An ad blocker installed in the persistent Chrome browser profile (strongly recommended—ads can shift the game layout or interrupt scanning).
- [Visual Studio Code](https://code.visualstudio.com/) (optional, for editing settings and running scripts)

## Scripts Overview

| Script | Description |
|---|---|
| `daily-challenge.js` | End-to-end Daily Challenge runner: scans the Calendar tab, launches incomplete puzzles, detects live board mode, enters only the required cells, retries failed challenges, and chains puzzles via **Play**. |
| `classic.js` | Runs Classic Sudoku solving, achievement sequences, and multi-puzzle farming. |
| `irregular.js` | Runs Irregular Sudoku solving, achievement sequences, and multi-puzzle farming. |
| `ice.js` | Runs Ice Breaker Sudoku solving, ice HP detection, achievement sequences, and multi-puzzle farming. |
| `calibrate.js` | Auto-detects the Sudoku board and completion screen buttons, saving `calibration.json` and overlay images for verification. |
| `calibrate-daily.js` | Maps the Daily Challenges menu frame, tabs, calendar grid, and mode panels, saving `calibration-daily.json` and overlay images for verification. |

## Solving Modes

When you run a script, you will be prompted to choose a mode.

### `daily-challenge.js`

Launch from the **Daily Challenges** screen (Calendar tab preferred).

| Input | Mode | Behavior |
|---|---|---|
| `Enter` | Full month (up to today) | Completes all incomplete dates from Day 1 through today, chaining puzzles automatically via **Play**. |
| `G` | Gold medal | Targets **20** total green days in the current month, then clicks **Done** to verify on the Calendar. |
| `S` | Silver medal | Targets **11** total green days in the current month, then clicks **Done** to verify on the Calendar. |
| `B` | Bronze medal | Targets **4** total green days in the current month, then clicks **Done** to verify on the Calendar. |

### `classic.js` and `irregular.js`

| Input | Mode | Behavior |
|---|---|---|
| `v` | Vertical | Solves only the first 4 columns. |
| `h` | Horizontal | Solves only the first 4 rows. |
| `n` | Solve only | Scans and prints the solution without automatic input. |
| `a` | Achievements | Opens the achievement sequence menu (supports `7` for `Lucky 7's`, `x` for `X Marks the Spot`, `4` for `Four Corners`, and `9` for `Order Matters`). |
| `Enter` | Full board | Solves the entire puzzle (or farms consecutive puzzles). For consecutive puzzles, the terminal will ask for a number of how many puzzles to complete. |

### `ice.js`

| Input | Mode | Behavior |
|---|---|---|
| `n` | Solve only | Runs board detection, ice HP detection, solving, and move planning without entering digits. |
| `a` | Achievements | Opens the achievement sequence menu. Supports `4` for `Ice Destroyer`. |
| `Enter` | Normal | Solves the puzzle in an efficient manner. Plans moves prioritizing (1) most living ice blocks hit per move, (2) highest combined HP among hit blocks, and (3) immediate destroys. Never selects a currently iced cell, and unlocks cleared cells once they shatter. |

## Controls

- **Stop automation at any time:** Press **`Escape`** to abort cleanly.
- **Keep the game window visible:** Do not minimize, maximize, cover, or move the Microsoft Sudoku window while a run is active.

## How It Works

1. **Menu Navigation (Daily Challenges)** — Focuses the game window, verifies the Calendar tab is active, scans completed vs. incomplete days up to today, clicks the next incomplete date, and launches the next incomplete mode panel.
2. **Board Detection & Capture** — Skips loading animations, locates the Sudoku board (snapping cleanly to all four outer dark-blue borders), and captures a screenshot of the board.
3. **Mode & Requirement Detection** — In `daily-challenge.js`, identifies whether the active board is Classic, Irregular, or Ice Breaker, and reads the top requirement pill bar (`0/3 columns`, `2/3 blocks`, etc.) for targeted solving.
4. **Scan & Solve** — Preprocesses the board screenshot and uploads it to [SudokuSpoiler](https://sudokuspoiler.com/sudoku/9) via a persistent Playwright Chrome window, then validates and solves the puzzle locally.
5. **Automated Entry & Repair** — Enters either the targeted groups (stopping early as soon as the puzzle clears), the full/partial board, or the ice-breaking move sequence. If any cell is missed during fast entry, the solver detects and repairs it automatically.
6. **Completion & Progression** — Detects the **Challenge Complete** / completion screen, skips animations, clicks **Play** (or **Done** once a medal target is reached), and transitions to the next puzzle.

**Why does a browser open?**

Direct API requests proved unreliable when the system clock was backdated (for accessing past Daily Challenges), so the scripts use Playwright with a persistent browser profile to upload the screenshot, keep an ad blocker active, and read back the scanned board.

## Setup

### 1. Download the repository

Clone the repository or download and extract it to a folder on your computer.

### 2. Install Node.js and dependencies

Install [Node.js](https://nodejs.org/), open a terminal in the project folder, and install dependencies:

```cmd
npm install
```

### 3. Prepare Microsoft Sudoku (and your terminal)

1. Open the **Windows desktop version** of Microsoft Sudoku.
2. Position the Sudoku window on the **left side** of your screen, and place your terminal on the **right side** so it never overlaps the board or Daily Challenges menu. Use (Windows key + Arrow keys) to snap each window to the sides of your screens with no overlap.
3. Keep the game window un-maximized (not fullscreen) and at a consistent size.
4. *(Recommended on Windows)* Right-click the `cmd.exe` title bar → **Properties** → **Options** → uncheck **QuickEdit Mode**. This prevents an accidental mouse click inside the terminal from pausing script output.

### 4. Calibrate for regular puzzles

Open a Sudoku puzzle so the board is clearly visible, then run:

```cmd
node calibrate.js
```

Follow the prompts—after pressing **Enter**, tab back into Microsoft Sudoku during the brief countdown so it captures the focused game window. Open the generated overlay images to confirm the detected boxes frame the entire board (all four outer borders) and completion buttons evenly.

You only need to re-run this if you move/resize the game window or change display scaling. This is why using (Windows key + Arrow keys) is recommended, so that the position of the game window is consistent.

### 5. Calibrate for Daily Challenges

Open **Daily Challenges → Calendar** tab in Microsoft Sudoku, then run:

```cmd
node calibrate-daily.js
```

Follow the two prompts (Calendar tab, then Selected Date tab), tabbing back into Microsoft Sudoku during each 3-second countdown. Inspect `daily-cal-calendar.png` and `daily-cal-day.png` to confirm the yellow frame, tabs, calendar grid, and mode panels align cleanly.

### 6. Set up the persistent Chrome profile and ad blocker (strongly recommended)

Because direct requests to [SudokuSpoiler](https://sudokuspoiler.com/sudoku/9) were unreliable when the Windows clock is backdated for past Daily Challenges, the scripts launch a separate, visible **Google Chrome** window to upload and scan the board screenshot (the scripts still validate and solve the puzzle locally).

To keep your normal browser separate and let an ad blocker stay active across runs, the scripts reuse a dedicated Chrome **user data directory** stored in a **`chrome-sudoku-profile`** folder at the root of the project (next to `package.json`). Chrome locks an entire user data directory whenever *any* window using it is open—so pointing the scripts at your regular Chrome directory would fail with a file-lock error whenever Chrome is already running. Using `chrome-sudoku-profile` avoids that conflict and keeps your everyday Chrome profile untouched.

You must have **Google Chrome** installed, and an ad blocker is practically required for smooth farming and Daily Challenge runs (otherwise ads or pop-up overlays on SudokuSpoiler can interrupt or slow down scanning).

1. **Open Command Prompt in the project folder.** The easiest way is to open the project folder in Windows File Explorer, click the address bar, type `cmd`, and press **Enter**.
2. **Create and launch the dedicated Chrome profile.** You do **not** need to create the folder or profile beforehand—running this command tells Chrome to automatically create `chrome-sudoku-profile` (with a fresh profile inside it) if it does not exist yet, and opens a clean Chrome window using it:

   ```cmd
   start "" chrome --user-data-dir="%CD%\chrome-sudoku-profile"
   ```

   *(If Windows cannot find `chrome`, run the full path instead—for example:)*

   ```cmd
   start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="%CD%\chrome-sudoku-profile"
   ```

   *(Other common install paths are `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe` and `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`. Running the same command later reopens the existing profile instead of overwriting it.)*

3. **Skip signing in.** On the first-run screen, choose **Continue without an account** (or dismiss the sign-in/sync prompt). Do not link a personal Google account, leaving it signed out keeps personal data out of the project folder.
4. **Install and enable an ad blocker.** Go to the Chrome Web Store, install your preferred ad blocker, then open `chrome://extensions` and confirm its toggle is turned **On**.
5. **Optional quick check.** Visit `https://sudokuspoiler.com/sudoku/9` in that same window to confirm the page loads without intrusive ads blocking the scanner, and dismiss any one-time cookie or consent banner (those preferences are saved inside `chrome-sudoku-profile` too).
6. **Close the dedicated Chrome window completely.** Close the entire window—not just the tab—before running any script. Only one Chrome process can use `chrome-sudoku-profile` at a time, so leaving it open will stop the scripts from launching it. *(Your regular Chrome windows can stay open normally.)*

Subsequent runs will automatically reuse `chrome-sudoku-profile` with your ad blocker enabled. The folder is listed in `.gitignore` so browser cache and session data are never committed in the event that you wish to fork this repository and commit your own modifications.

- **If you hit a profile/lock error later:** Make sure no Chrome window launched with `chrome-sudoku-profile` is still open (including in the background).

### 7. Run a solver

For Daily Challenges:

```cmd
node daily-challenge.js
```

Or run an individual mode solver directly:

```cmd
node classic.js
node irregular.js
node ice.js
```

Follow the prompt, leave the game window visible while digits are being entered, and press **`Escape`** anytime to stop early.

## Known Bugs & Limitations

- **Window & DPI sensitivity:** Moving or resizing the game window after calibration (including sudden size changes caused by ads toggling on or off) can misalign clicks and affect Ice Breaker crack detection or Irregular wall detection. Re-run `node calibrate.js` (and `node calibrate-daily.js` for menus) whenever your layout changes.
- **Unfocused requirement pill:** Microsoft Sudoku hides the top grey requirement pill bar when the window loses focus. If a fallback read misses it after Chrome closes, the script falls back to full-board entry with early stopping.
- **Fast auto-fill misses:** Rapidly entering digits can occasionally skip a cell (most often in Classic or Irregular). Built-in repair catches most misses automatically, though rare stalls can still happen in extremely rare circumstances (runs of 150+ puzzles have been verified).
- **Low-contrast or thin Irregular walls:** Very thin region dividers (such as 2-pixel walls) may occasionally require adjusting contrast/threshold settings.
- **Ads and external scanner changes:** Layout changes or ads on SudokuSpoiler can still interrupt puzzle scanning.

## Disclaimers

- This is basically vibe-coded slop, but it does get the job done for 100% achievements with minimal hands on time.

---

*This is a personal automation project for Microsoft Sudoku daily challenges. It is provided as-is, and some modes may require manual intervention.*