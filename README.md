# Survey Scanner

Turns scanned paper surveys into an Excel dataset, using the variable names and numeric codes of the
survey's Qualtrics export (QSF) and the project's codebook. Anything uncertain is flagged for a person to
check next to the scan.

This repository holds **code only**. No survey forms, scans or responses are stored here: each user loads
their own form files into the app on their own computer.

There are two ways to run it. Both use the same engine and produce the same Excel layout.

| | Website (recommended) | Local app (`app.py`) |
|---|---|---|
| Install | nothing: open the site in Chrome, Edge or Firefox | Python, poppler |
| Reads marks | in your browser, by comparing each page with the blank form | with Claude (Anthropic API key) |
| Handwriting (IDs, numbers, write-ins) | detected and flagged; you type it beside the scan | transcribed by the model |
| Where scans go | nowhere: they stay in that browser on that computer | to the Anthropic API |

## Website

Everything happens inside your browser and nothing is uploaded:

- PDFs are turned into page images in the browser (pdf.js).
- Each page is matched against the pages of the blank form, at a range of sizes and both ways up, to find which
  page it is (photocopies and "fit to page" printing change the size). It is lined up with that page, every
  answer box is located on the scan, and ink that isn't printed on the blank form is counted against the scan's
  local background (`web/omr.js`). A clear mark counts as an answer; a faint or ambiguous mark, or ink spilling
  from a neighbouring box, is flagged as unsure. A question where nothing was found is flagged for a check, and
  a page that can't be identified or lined up well has every question flagged. Empty backs of sheets from
  two-sided scanning are skipped.
- Handwritten numbers (ID, zip code, age, counts) get a *suggested* reading from a small digit reader that runs in
  the browser (`web/digits.js`, weights in `web/digits.bin`). The suggestion is filled in for the reviewer, who
  checks it against the scan and saves; nothing is exported until then. Names and other free text are typed.
- Handwriting areas (respondent ID, zip, age, counts, "Other" lines) are checked for ink. If something is
  written there, the review screen asks you to type it.
- Readings, your corrections and the roster are stored in the browser's own storage (IndexedDB) on that
  computer. Another computer or browser profile starts empty.
- The survey engine (the same Python files as the local app) runs in the page through Pyodide.

### First use (once per browser)

1. Open the site and go to **Settings**.
2. **Survey form**: load the form's `spec.json`, or its `.qsf` plus its `mapping.json`.
3. **Blank survey**: load the printable PDF of the empty survey, exported from Word (not a scan).
   Answer boxes are found from its text. *Check the positions* shows each box with the question and answer it
   was matched to.

### Each batch

1. On the **Dashboard**, choose the scanner's PDFs and press *Process*. One survey per file or many in one
   file both work: a new survey starts at each page 1, and pages are identified by their content, so a page
   scanned out of order still lands in the right place.
2. **Review next** walks through everything flagged. The scan is shown with what was detected:
   green = read as marked, orange = unsure, blue = handwriting to type.
3. **Download Excel**.

*Mark sensitivity* in Settings changes how much ink counts as a mark; press *Re-read all pages* afterwards.

### Accuracy

Tested on made-up filled-in scans (ticks, crosses, slashes, filled and circled bubbles, faint marks, double
marks; pages rotated up to 1.3°, shifted, rescaled, blurred and speckled): every page was identified
correctly, about 97% of answers were read exactly, and the rest were flagged for review, with no wrong answer
left unflagged. Real scans will differ. Before relying on it, process about 20 surveys you have already coded
by hand and compare the Data sheet with your coding.

### Publishing

`.github/workflows/pages.yml` runs the tests and publishes only `index.html`, `web/` and the engine's `.py`
files to GitHub Pages. `config/forms/` is ignored by git (see `.gitignore`), so form files placed there
for the local app are never committed.

## Local app

Runs on your own computer as a local web page and reads pages with Claude, so it needs an Anthropic API key
and sends each page image to the Anthropic API.

1. Python 3.10 or newer, and poppler (Mac `brew install poppler` · Ubuntu `sudo apt install poppler-utils` ·
   Windows: download poppler and add its `bin` folder to PATH).
2. `pip install -r requirements.txt`
3. Put the form in `config/forms/<name>/` (see below) and set `form_dir` in `config/config.json`.
4. Set `ANTHROPIC_API_KEY`, then `python app.py` and open <http://127.0.0.1:5000>.

Upload PDFs on the dashboard or drop them into `data/inbox/`. Processing can be stopped and restarted;
pages already read are not sent again. Pages are read with structured outputs (`output_config.format`) at
effort `medium` (`CLAUDE_EFFORT`, `CLAUDE_MODEL` change this; `workers` in `config/config.json` sets how
many pages are read at once).

## Describing a survey

Everything specific to one survey lives in one folder, kept outside this repository's history:

| File | Who writes it | What it holds |
|---|---|---|
| `survey.qsf` | exported from Qualtrics | question wording, options, numeric codes |
| `mapping.json` | **you** (small, hand-edited) | page and paper question number per item, output column names, exceptions, settings |
| `codebook.xlsx` | optional | only used to check column names |
| `spec.json` | generated | the complete form description the app reads |
| blank form PDF | exported from Word | answer-box positions for the website |

1. Write `mapping.json`. The docstring at the top of `specbuilder.py` lists every item type
   (`single`, `grid`, `multi`, `id`/`number`/`zip`/`text`). Items are listed in the order they appear on
   each page. Anything that differs between paper and QSF goes here: `paper_labels` (printed wording that
   differs), `code_map` (codes that differ from the QSF), column names, ranges.
2. `python specbuilder.py <folder> --codebook <folder>/codebook.xlsx --sheet <sheet>` builds `spec.json`,
   checks it is consistent and lists any output column that is not in the codebook.
   (The website can also build it from the `.qsf` and `mapping.json`.)

`settings` in `mapping.json` controls the survey-specific checks, and each is optional:
`id_item` (required), `consent` (an item and the answer that counts as consent), `site` (derive a column
from ID ranges), `skip_rules` (answer to X requires/forbids Y), `check_visible_name` (local app: warn if a
name is legible on a page).

General rules applied to every form:

- Single-select with two marks: left blank and flagged, both candidates shown.
- Multi-select: 1 for checked, 0 for unchecked; if the whole question is blank, every column is blank.
- Write-in text with its box unchecked: text kept, flagged.

Not supported yet: ranking, sliders, side-by-side or multi-column matrices, and forms with no printed
page numbers (the website identifies pages by content, so it does not need them).

## Tests

`python tests/test_bridge.py`, `python tests/test_extractor_http.py`, `python tests/test_second_form.py`.
They use a small made-up form (`tests/example_form.py`), saved page readings and a fake API, so they need no
key, no network and no real survey.
