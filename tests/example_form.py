"""A small made-up survey used by the tests: "Workshop Feedback 2027", two pages.

Nothing here comes from a real survey or a real respondent.
"""
import json
import tempfile
from pathlib import Path


def q(tag, qtype, text, choices=None, recode=None, selector="SAVR"):
    p = {"DataExportTag": tag, "QuestionText": text, "QuestionType": qtype, "Selector": selector}
    if choices:
        p["Choices"] = {str(i): ({"Display": c} if not isinstance(c, tuple) else {"Display": c[0], "TextEntry": "true"})
                        for i, c in enumerate(choices, 1)}
        p["ChoiceOrder"] = list(range(1, len(choices) + 1))
    if recode:
        p["RecodeValues"] = {str(i): str(v) for i, v in enumerate(recode, 1)}
    return {"Element": "SQ", "Payload": p}


QSF = {"SurveyElements": [
    q("Satisfaction", "MC", "Overall, how satisfied were you?",
      ["Very dissatisfied", "Dissatisfied", "Neutral", "Satisfied", "Very satisfied"], [1, 2, 3, 4, 5]),
    q("Recommend", "MC", "Would you recommend us?", ["Yes", "No", "Not sure"], [1, 0, 99]),
    q("Reasons", "MC", "Why did you attend? Select all that apply.",
      ["Learning", "Networking", ("Other:",)], selector="MAVR"),
    q("Years", "TE", "How many years have you worked here?"),
]}

MAPPING = {
    "name": "Workshop Feedback 2027", "qsf": "survey.qsf", "total_pages": 2,
    "page_marker": "printed in the top right corner as 'p. X/2'",
    "settings": {"id_item": "RespID"},
    "items": [
        {"var": "RespID", "type": "id", "paper_q": "A", "page": 1, "prompt": "Badge number"},
        {"var": "Satisfaction", "type": "single", "qsf": "Satisfaction", "paper_q": "1", "page": 1},
        {"var": "Recommend", "type": "single", "qsf": "Recommend", "paper_q": "2", "page": 1},
        {"var": "Reasons", "type": "multi", "qsf": "Reasons", "paper_q": "3", "page": 2,
         "columns": ["R_Learn", "R_Network", "R_Other"], "text_col": "R_OtherText",
         "text_option": 3, "exclusive": []},
        {"var": "Years", "type": "number", "qsf": "Years", "paper_q": "4", "page": 2, "min": 0, "max": 60},
    ],
    "output_columns": ["RespID", "Satisfaction", "Recommend", "R_Learn", "R_Network", "R_Other",
                       "R_OtherText", "Years"],
}


def page(n, items):
    return {"footer_page_number": n, "footer_page_total": 2, "items": items}


FIXTURE = {"pages": [
    page(1, {"RespID": {"text": "5521", "legible": True},
             "Satisfaction": {"marked": ["4"]}, "Recommend": {"marked": ["3"]}}),
    page(2, {"Reasons": {"marked": ["1", "3"], "write_in": "Spouse made me"},
             "Years": {"text": "7", "legible": True}}),
    page(1, {"RespID": {"text": "5530", "legible": True},
             "Satisfaction": {"marked": ["1", "2"]}, "Recommend": {"marked": []}}),
    page(2, {"Reasons": {"marked": []}, "Years": {"text": "70", "legible": True}}),
]}




def run(s, x, y, w=None, h=11, font="sans-serif"):
    return {"s": s, "x": x, "y": y, "w": w if w is not None else len(s) * 5.5, "h": h, "font": font}


def bubble(x, y):
    return run("o", x, y, 11.4, 19, "monospace")


def square(x, y):
    return run("▢", x, y, 12.5, 15)


# The blank paper form as positioned text (what pdf.js gives for a Word-made PDF).
BLANK_RUNS = [
    [  # page 1
        run("Workshop Feedback 2027", 72, 60),
        run("A. Badge number ______________", 72, 100),
        run("1. Overall, how satisfied were you?", 72, 140),
        bubble(72, 160), run("Very dissatisfied", 90, 160),
        bubble(72, 180), run("Dissatisfied", 90, 180),
        bubble(72, 200), run("Neutral", 90, 200),
        bubble(300, 160), run("Satisfied", 318, 160),
        bubble(300, 180), run("Very satisfied", 318, 180),
        run("2. Would you recommend us?", 72, 240),
        bubble(72, 260), run("Yes", 90, 260),
        bubble(72, 280), run("No", 90, 280),
        bubble(72, 300), run("Not sure", 90, 300),
        run("p. 1/2", 500, 741),
    ],
    [  # page 2
        run("3. Why did you attend? Select all that apply.", 72, 82),
        square(72, 102), run("Learning", 90, 102),
        square(72, 122), run("Networking", 90, 122),
        square(72, 142), run("Other: ______________________", 90, 142),
        run("4. How many years have you worked here? __________", 72, 190),
        run("p. 2/2", 500, 741),
    ],
]


def build_form_dir(d: Path) -> Path:
    """Write survey.qsf + mapping.json into d and build spec.json there."""
    import specbuilder
    (d / "survey.qsf").write_text(json.dumps(QSF))
    (d / "mapping.json").write_text(json.dumps(MAPPING))
    assert specbuilder.main([str(d)]) == 0
    return d / "spec.json"


def spec_text() -> str:
    with tempfile.TemporaryDirectory() as t:
        return build_form_dir(Path(t)).read_text(encoding="utf-8")
