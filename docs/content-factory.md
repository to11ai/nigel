# Review and deliver a local cut

The [content-factory project](../examples/content-factory/project.yaml) turns a one-word brief into two scenes. `sunset` goes from orange to navy with a falling tone. `sunrise` reverses both. The tones stand in for narration. No model, harness, provider or login takes part.

Follow the [converter setup](video-converter.md) through starting the trusted local API and runner. Use a fresh data directory, the same `NIGEL_DATA` in both terminals and only trusted projects and inputs. The commands run as your OS user. Keep Node, FFmpeg and FFprobe on `PATH`. In the second terminal, define `nigel` as shown there, then run these commands **instead of** applying the converter:

```sh
nigel apply examples/content-factory
printf 'sunset\n' > brief.txt
nigel task create --project content-factory --title 'Two scenes' --file brief.txt=./brief.txt
```

Set `id` to the returned task id. The task keeps its own copy of the brief. `wait` exits with 4 at each open gate. Use the digest printed by `approval show` for both the download and the decision. Choose a new directory for each download.

```sh
id=TASK_ID
nigel task wait "$id"
nigel task approval show "$id" creative
nigel task download "$id" --approval creative --digest CREATIVE_DIGEST -o review-1
```

Read `brief.txt` and `catalogue.json` and play `preview.mp4` in `review-1`. The catalogue lists the original clips and audio as unavailable in the review workspace. The [technical checks](internals/test-fixtures.md#media-checks) already ran. Judge the colours and sound yourself.

To try a revision, run `nigel task reject "$id" creative --digest CREATIVE_DIGEST --note 'Try a fade'`. Repeat the inspection with a new digest and directory. The edits are preset: a straight cut, then a fade in, then fades at both ends. The project does not interpret the note. Either rejection starts another round with the retained sources. After three unsuccessful rounds the task needs a decision.

```sh
nigel task approve "$id" creative --digest CURRENT_CREATIVE_DIGEST
nigel task wait "$id"
nigel task approval show "$id" release
nigel task download "$id" --approval release --digest RELEASE_DIGEST -o candidate
```

Play both files in `candidate`. Rejecting `release` sends the next cut through creative review and a fresh release approval. To accept and compare the delivered copies:

```sh
nigel task approve "$id" release --digest RELEASE_DIGEST
nigel task wait "$id"
nigel task download "$id" delivery/cut.mp4 -o final.mp4
nigel task download "$id" delivery/preview.mp4 -o proxy.mp4
cmp candidate/cut.mp4 final.mp4
cmp candidate/preview.mp4 proxy.mp4
```

Both comparisons should exit silently. Stop the runner in the first terminal. For a local generation replacement, change the `script`, `clips` and `narration` commands in the project. Keep the two one-second, 20 fps 640×480 clips at `first.avi` and `second.avi` and the two-second audio at `narration.wav`. Assembly onward needs no change. Mark a replacement repeatable only if running it again is safe.
