"""Generate synthetic examples only. Train an experimental MLX adapter."""
import json
import random
import subprocess
import sys
from bench import ROOT, BASE, CASES, HOLDOUT, messages

pairs = {}
for noun in "report image project contract invoice record application archive meeting ticket note page".split():
    for verb in "delete move open rename copy remove close".split():
        for final in "save archive rename copy keep open".split():
            if verb != final:
                pairs[f"{verb} the {noun}, actually no, {final} it"] = f"{final.title()} the {noun}."
        for prefix in ["um, ", "uh, ", "", "please ", "never ", "do not ", "don't "]:
            keep = "" if "," in prefix else prefix
            pairs[f"{prefix}{verb} the {noun}"] = f"{keep}{verb} the {noun}.".capitalize()
    for start, end in [("Monday", "Wednesday"), ("Saturday", "Sunday"), ("Friday", "Tuesday")]:
        pairs[f"review the {noun} on {start}, actually change that to {end}"] = f"Review the {noun} on {end}."
    for number, change in [("one", "four"), ("three", "eight"), ("ten", "eleven")]:
        pairs[f"we need {number}, sorry, {change} copies of the {noun}"] = f"We need {change} copies of the {noun}."
    for name, other in [("Alex", "Joe"), ("Fran", "Jane"), ("David", "Sam")]:
        pairs[f"send the {noun} to {name}, no, send it to {other}"] = f"Send the {noun} to {other}."
for token in "AppRoot.js report.md customer_id loadData useEffect BetaAPI CSS assets/icon.svg 7007 3124 five six".split():
    for verb in ["check", "preserve", "keep", "never change", "do not remove", "please use"]:
        pairs[f"{verb} {token}"] = f"{verb.capitalize()} {token}."
for subject, wrong, right in [("they", "was", "were"), ("we", "was", "were"), ("she", "have", "has"),
                              ("he", "have", "has"), ("the rows", "is", "are"), ("the icons", "is", "are")]:
    for tail in ["ready", "on time", "in the office", "outside"] if wrong != "have" else ["a cat", "two photos", "a message", "a new job"]:
        pairs[f"{subject} {wrong} {tail}"] = f"{subject.capitalize()} {right} {tail}."

# Diverse preservation examples discourage truncating clauses and identifiers.
for obj in ["the form", "the menu", "the banner", "the card", "the page", "the dialog", "the grid", "the export"]:
    for action in ["update", "move", "check", "keep", "review", "test"]:
        for constraint in ["Leave the toolbar alone.", "Keep all labels.", "Do not change colors.", "Only on desktop."]:
            pairs[f"{action} {obj}. {constraint}"] = f"{action.title()} {obj}. {constraint}"
        pairs[f"can you {action} {obj}?"] = f"Can you {action} {obj}?"
        pairs[f"I said do not {action} {obj}"] = f"I said do not {action} {obj}."
        pairs[f"please {action} {obj} in the morning"] = f"Please {action} {obj} in the morning."
    for token in ["RouteName", "onClick", "userKey", "loadItem", "ItemView", "onSave"]:
        for path in ["src/View.tsx", "test/form.ts", "app/Main.jsx"]:
            pairs[f"keep {token} in {path} for {obj}"] = f"Keep {token} in {path} for {obj}."
            pairs[f"update {token} in {path}"] = f"Update {token} in {path}."
    for phrase in ["the code", "the test", "the handler", "the page", "the form"]:
        pairs[f"um, uh, can you review {phrase}?"] = f"Can you review {phrase}?"
        pairs[f"I like, um, {phrase}"] = f"I like {phrase}."
for number, other in [("six", "ten"), ("two", "nine"), ("seven", "four"), ("thirty", "forty"), ("five", "three")]:
    for noun in ["chairs", "tables", "copies", "slides", "cards", "tickets", "labels", "rooms"]:
        for agent in ["we", "they", "you"]:
            pairs[f"{agent} need {number}, sorry, {other} {noun}"] = f"{agent.title()} need {other} {noun}."
for who in ["Ana", "Eli", "Lea", "Zoey", "Ron", "Mary", "Luke", "Kim"]:
    for other in ["John", "Al", "Lisa", "Jack", "Eva"]:
        for verb in ["send", "forward", "mail"]:
            pairs[f"{verb} it to {who}, no, {verb} it to {other}"] = f"{verb.title()} it to {other}."
for when in ["tomorrow", "on Friday", "later", "at noon", "this morning"]:
    for noun in ["a deadline", "a booking", "a call", "a review"]:
        for subject in ["she", "he"]:
            pairs[f"{subject} have {noun} {when}"] = f"{subject.title()} has {noun} {when}."
for item in ["links", "icons", "headings", "labels", "rows", "badges", "images", "controls"]:
    for adj in ["wide", "thin", "large", "short", "bright", "dark"]:
        pairs[f"the {item} is too {adj}"] = f"The {item} are too {adj}."

assert not set(pairs).intersection(row[0] for row in CASES + HOLDOUT)
data = ROOT / "out" / "data"
data.mkdir(parents=True, exist_ok=True)
rows = list(pairs.items())
random.Random(42).shuffle(rows)
for split, examples in [("train", rows[48:]), ("valid", rows[:48])]:
    with (data / (split + ".jsonl")).open("w") as f:
        for raw, edited in examples:
            answer = {"role": "assistant", "content": edited}
            print(json.dumps({"messages": [*messages(raw), answer]}), file=f)
print(len(rows) - 48, "training examples", flush=True)
subprocess.run([sys.executable, "-m", "mlx_lm", "lora", "--model", BASE,
                "--train", "--data", str(data), "--mask-prompt", "--seed", "42",
                "--num-layers", "8", "--batch-size", "4", "--iters", "450",
                "--learning-rate", "0.00005", "--steps-per-eval", "100", "--val-batches", "6",
                "--max-seq-length", "192", "--adapter-path", str(ROOT / "out" / "refine-v2")], check=True)
