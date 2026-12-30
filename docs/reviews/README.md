# Reviews

One file for each reviewed pull request, written by the [code-review](https://github.com/nikovirtala/skills/blob/main/code-review/SKILL.md) skill of nikovirtala/skills and committed to the pull request's branch when the review ends. It says what the change was checked against, what was found and what became of it, what was not checked, and which bugs the review missed.

A pull request merged after this folder was added that has no file here was not reviewed. Small changes get a file too, a short one.

The name is `<date>-pr-<number>.md`. The fields, their allowed values and the form of "Missed" are in [the review file's format](https://github.com/nikovirtala/skills/blob/main/code-review/references/review-file.md).

Unfixed security weaknesses and private prompt text are never written here.

A pull request that only adds or changes files in this folder does not run the test suites ([documents and records](../testing.md#documents-and-records)).

`biome.json` leaves this folder out: biome's Markdown formatter wants a blank line after the opening `---` of the front matter, and the skill's format has none.
