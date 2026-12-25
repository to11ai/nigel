# Review and deliver a local cut

The [content-factory project](../examples/content-factory/project.yaml) turns a one-word brief into two scenes. `sunset` goes from orange to navy with a falling tone. `sunrise` reverses both. The tones stand in for narration. You judge the preview, then approve the exact files to deliver. Both decisions use the same local account. You need no harness, model or vendor login.

Follow the [converter setup](video-converter.md) through defining `nigel` in the second terminal. You don’t need a recording. Use only trusted projects and inputs: the commands run as your OS user. In that terminal, apply the content project instead of the converter. **If `brief.txt` already exists, move it first.** The `printf` command overwrites it.

```sh
nigel apply examples/content-factory
printf 'sunset\n' > brief.txt
nigel task create --project content-factory --title 'Two scenes' --file brief.txt=./brief.txt
```

Set `id` to the returned task id. The task keeps its own copy of the brief. `wait` exits with 4 at each open gate. Replace each `*_DIGEST` with the `Digest` from `approval show` for that request. Use it for both the download and the decision. **With `--digest`, nigel submits your decision without confirmation.** Choose a new directory for each download.

```sh
id=TASK_ID
nigel task wait "$id"
nigel task approval show "$id" creative
nigel task download "$id" --approval creative --digest CREATIVE_DIGEST -o review-1
```

Read `brief.txt` and `catalogue.json` and play `preview.mp4` in `review-1`. The catalogue lists the original clips and audio as unavailable in the review workspace. The [technical checks](internals/test-fixtures.md#media-checks) already ran. Judge the colours and sound yourself.

To try a revision, run `nigel task reject "$id" creative --digest CREATIVE_DIGEST --note 'Try a fade'`. Repeat the inspection with a new digest and directory. The edits are preset: a straight cut, then a fade in, then fades at both ends. The project does not interpret the note.

The creative and release reviews [share three rounds](user/learn/processes.md#conditions-and-exceptions). A technical check that doesn’t pass uses up a round too. If the first or second round doesn’t pass, a new edit starts with the retained sources. If the third doesn’t, the task needs a decision and `wait` exits with 3. When a technical check is the reason, find the cause with `nigel task tail "$id" --verbose`. Then create a new task to try again. If the preview matches the brief, approve it and inspect the release:

```sh
nigel task approve "$id" creative --digest CURRENT_CREATIVE_DIGEST
nigel task wait "$id"
nigel task approval show "$id" release
nigel task download "$id" --approval release --digest RELEASE_DIGEST -o candidate
```

Play both files in `candidate`. To reject them, run `nigel task reject "$id" release --digest RELEASE_DIGEST --note 'Try again'`. If another round starts, repeat both reviews with fresh digests and directories. Use the directory for the release you approve in both comparisons below. To accept and compare the delivered copies:

```sh
nigel task approve "$id" release --digest RELEASE_DIGEST
nigel task wait "$id"
nigel task download "$id" delivery/cut.mp4 -o final.mp4
nigel task download "$id" delivery/preview.mp4 -o proxy.mp4
cmp candidate/cut.mp4 final.mp4
cmp candidate/preview.mp4 proxy.mp4
```

Both comparisons should exit silently. [Check which file versions you approved](user/learn/processes.md#history-and-accountability) while nigel is running. Stop the runner with Ctrl+C in the first terminal.

To generate different scenes locally, change the `script`, `clips` and `narration` commands in the project. Keep the two one-second, 20 fps 640×480 clips at `first.avi` and `second.avi` and the two-second audio at `narration.wav`. Assembly onward needs no change. Mark a replacement repeatable only if running it again is safe.
