# Microsoft Sudoku Daily Challenge Solver

A collection of Node.js scripts designed to streamline daily challenge achievements in **Microsoft Sudoku for Windows**.

The scripts capture your Sudoku board, send a screenshot to an online Sudoku scanner, solve the puzzle, and automatically enter the solution for you.

## Features

- **Classic Sudoku** — Solves standard daily challenges.
- **Irregular Sudoku** — Handles puzzles with irregularly shaped regions.
- **Ice Sudoku** — Attempts to solve ice challenges by accounting for ice-block mechanics. Results can vary, but it will typically get you most of the way through a puzzle.
- **Partial solving modes** — Solve only part of a board for challenges that require it.
- **Automatic input** — Uses mouse and keyboard input to fill in the solution.

## Requirements

- [Microsoft Sudoku](https://apps.microsoft.com/) — Windows desktop version
- [Node.js](https://nodejs.org/)
- An ad blocker (recommended, as ads can occasionally interrupt the process)
- [Visual Studio Code](https://code.visualstudio.com/) (optional, but helpful for editing configuration and using the terminal)

## Scripts

| Script | Description |
|---|---|
| `classic.js` | Solves standard Sudoku challenges. |
| `irregular.js` | Solves irregular-region Sudoku challenges. |
| `ice.js` | Attempts to solve ice challenges. This mode is less reliable and may require some manual input. |

### Solving modes

`classic.js` and `irregular.js` support three modes. When you run either script, you'll be prompted to choose one.

| Input | Mode | Behavior |
|---|---|---|
| `v` | Vertical | Solves only the first 4 columns. |
| `h` | Horizontal | Solves only the first 4 rows. |
| Enter | Full board | Solves the entire puzzle. Recommended for Expert boards. |

## How It Works

The scripts automate the process in a few steps:

1. **Capture** — Take a screenshot of the Sudoku board using coordinates configured in `config.js`.
2. **Scan** — Open a browser instance and upload the screenshot to [SudokuSpoiler](https://sudokuspoiler.com/sudoku/9), which identifies the digits on the board.
3. **Solve** — Calculate a valid Sudoku solution from the scanned puzzle.
4. **Enter** — Use mouse clicks and keyboard input to fill in the missing numbers.

Irregular and ice challenges require additional image-processing steps to improve board recognition and handle their unique mechanics.

**Why does a browser open?**

The scripts use a browser to upload the screenshot and retrieve the scanner's response. Direct API requests were unreliable when the system clock was backdated, so using a browser proved to be a more practical workaround.

## Setup

### 1. Download the repository

Clone the repository or download and extract it to a folder on your computer.

### 2. Install Node.js

Download and install [Node.js](https://nodejs.org/) if you haven't already.

### 3. Open the project

Open the project folder in Visual Studio Code, or navigate to it using a terminal.

Install the project's dependencies if a `package.json` is included:

```bash
npm install
```

### 4. Prepare Microsoft Sudoku

1. Open the **Windows desktop version** of Microsoft Sudoku. Emulators such as BlueStacks are not supported.
2. Position the Sudoku window on the **left side** of your screen, with your terminal on the right.
3. Open the daily challenge you want to solve.
4. Make sure the game window is not maximized or in fullscreen.

### 5. Configure the board coordinates

The scripts use `config.js` to determine where the Sudoku board is located on your screen.

Run one of the scripts for the first time:

```bash
node classic.js
```

The script will save a screenshot named `sudoku-crop.png` in the project directory.

Open the screenshot and check whether the entire Sudoku board is captured correctly. If not, adjust the coordinates and dimensions in `config.js`, then run the script again.

You may need a few attempts to get the positioning right. Aim to capture the entire board with approximately **10 pixels of margin** around its outside edges.

Once the crop is correct, you shouldn't need to change the coordinates again unless you move or resize the game window.

### 6. Run a solver

Run the script corresponding to the challenge you want to complete:

```bash
node classic.js
```

```bash
node irregular.js
```

```bash
node ice.js
```

For the classic and irregular solvers, enter `v` or `h` when prompted to solve part of the board, or simply press **Enter** to solve the entire board.

Keep the game visible and avoid moving the window while the script is running, as the automation relies on screen coordinates.

## Known Limitations

- **Manual positioning:** Board coordinates currently need to be configured by hand.
- **Ice challenges:** Ice-block health and damage mechanics are difficult to estimate reliably, so the ice solver may not complete every puzzle.
- **Board recognition:** Incorrectly scanned digits can prevent the solver from finding a valid solution.
- **Screen layout:** Moving or resizing the game window after configuration can cause clicks to land in the wrong cells.
- **Ads and browser behavior:** Ads or changes to the Sudoku scanner website may interrupt the process.

## Future Improvements

This project started as a quick personal automation tool, so there are plenty of things I'd like to improve:

- [ ] **Better board detection** — Automatically locate the Sudoku board instead of requiring manual coordinates.
- [ ] **Automatic progression** — Detect when a board is complete and move on to the next challenge or board.
- [ ] **Improved ice solving** — More accurately estimate ice-block health and plan moves around ice mechanics.
- [ ] **More reliable scanning** — Improve digit recognition and recover from incorrect scans.

Contributions, suggestions, and improvements are welcome!

---

*This is a personal automation project for Microsoft Sudoku daily challenges. It is provided as-is, and some modes may require manual intervention.*