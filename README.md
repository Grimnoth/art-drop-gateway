# art-drop-gateway

A private review site for an artist's deliveries, built on Cloudflare's free tier and kept current by a
free GitHub Actions job.

The gallery opens as an art viewer. Use **Traits** to narrow the gallery by character attributes.
Each value shows how many items match it in the current gallery and with the other selected traits.
Open an image to see all its traits and tap a trait there to apply it to the gallery.
To restore review controls, notes, exports, and review writes for the site, set `REVIEW_ENABLED = "true"` in the Worker's `[vars]` and deploy. Previously saved reviews
remain available in review mode.

An artist delivers layered art (a character, a background and the combined image for each item) as releases
of a private GitHub repo. This project puts that art behind one password, lets a team flag what needs work,
gives the artist a clean list of the flags, and publishes each new release by itself, overnight.

- **The gate:** a Cloudflare Worker (`site/worker.js`) serves the art from a private R2 bucket. Every request
  needs the shared password. The login's user name labels that person's flags.
- **The review:** `tools/gallery.html` is the whole front end, one file. Reviewers flag items with reasons and
  notes, filter by trait, and sort the flags in a fix list. Reviews live in D1.
- **The artist view:** when the artist signs in with their name, the site opens on their flags only.
- **Re-review:** when flagged art changes, its previous flags and notes stay and its state becomes **Needs
  re-review**. Reviewers can filter that queue, inspect the new art, then remove or update their own flags.
  Every reviewer with an old flag must revisit it. Bulk page approval leaves flags alone. The fix list,
  artist view and CSV exports use the same state; pending re-reviews are not sent back to the artist.
  Each review records the art version it was made against, so a tab showing older art cannot acknowledge a
  newer version just by saving later. Saves also check the gallery's catalog version and ask stale tabs to
  reload before changing any reviews or fix-list decisions.
- **The update:** `tools/pull_update.py` compares the artist's latest release with the site by checksum,
  downloads only the ZIPs that changed, and publishes only the changed items.
- **Vampire review:** when configured, `/?backgrounds=all` opens the whole vampire collection for a
  single delivery. Scroll through pages of before/after pairs, or filter to unchanged art.
  Unchanged items have an empty After slot and an inline flag button for missed changes.
  Each changed item has a button to choose which version the gallery should display. The choice switches the background and matching
  composite together. If a later delivery replaces that artwork, its new art stays visible.

The optional private R2 object `meta/background-options.json` supplies the delivery `tag`, all
vampire `ids`, and `items` keyed by the changed IDs. Each item has `previous` and `delivered`
references with the same `v` and `tv` fields as the catalog. Both entries must reference the same
character. Empty layer and thumbnail prefixes refer to the original files. Optional
`previousReviews` maps reviewer names to their captured reviews by ID. The page shows the record
associated with the supplied login name. Background choices are stored as events in D1. They do
not replace artist assets or review records.

## How an update stays safe

The bucket is the only copy of the art, so the update never overwrites a file in it.

1. Changed images and new thumbnails go to new keys under `r/<run key>/`. The site does not use them yet.
2. The work goes one ZIP at a time and one item at a time, so disk use stays near one ZIP. A full re-render of
   tens of gigabytes fits on GitHub's free runner.
3. One last write of `meta/items.json` names the release and where each item's files are. That write switches
   the site, all at once.

A run that stops at any point leaves the site on the old release, whole. The next run continues from
`meta/progress.txt`. The tests stop a publish before each of its writes and check both promises.
Artwork uses Wrangler's bulk upload command in groups of at most 300 files, paced to the same request budget.
Each ZIP's progress is saved only after all its artwork uploads succeed. A batch delivery also supplies its
unchanged layers for measurement, so the updater does not download those layers again from the live site.

## Set it up

You need a Cloudflare account, `wrangler`, Python 3.12 with Pillow, and the `gh` CLI.

1. Create an R2 bucket and a D1 database. Apply `site/schema.sql` to the database.
2. Copy `site/wrangler.example.toml` to `site/wrangler.toml`. Fill in your domain, bucket, database and display
   words. That file is never committed.
3. Create `.env` in the repo root, also never committed:

   ```bash
   DELIVERY_REPO=artist-account/private-delivery-repo
   R2_BUCKET=your-bucket
   ```

4. Import the first delivery. Download it, extract its index ZIP into `index/`, measure it, then upload it:

   ```bash
   tools/download.sh
   ```

   ```bash
   python3 -I tools/build.py && python3 -I tools/build.py --export
   ```

   ```bash
   tools/upload.sh <release tag>
   ```

5. Deploy the site. The first time, the script also sets a generated password and prints where it is:

   ```bash
   tools/deploy.sh --first-install   # first deploy only
   tools/deploy.sh                   # every later deploy
   ```

   Deploy only merged code. `tools/deploy.sh` runs `tools/check-main.sh` first and refuses unless the checkout is
   clean and exactly `origin/main`, because the next deploy of main replaces anything that was not merged. It
   tags the version with the commit, so `wrangler deployments status --config site/wrangler.toml` shows which
   commit is live. A deploy never changes an existing password (`--first-install` only sets one when none
   exists); rotate it with `wrangler secret put REVIEW_PASSWORD --config site/wrangler.toml`.
   The committed code, migrations and assets come from a snapshot of that commit, so later edits in the checkout
   cannot ship. Only the local, uncommitted `site/wrangler.toml` is copied in; keep its `assets` directory and
   migrations inside `site/` as in the example config. Always deploy with `tools/deploy.sh` rather than a direct
   `wrangler deploy`.

   Upgrades first apply the D1 migrations, adding the default-empty `reviews.art_version` column while
   preserving existing flags and notes. Wrangler tracks applied migrations, so reruns do not repeat them,
   and a migration failure stops deployment.
   Existing reviews and older clients have no version acknowledgement and stay pending after an art update.

6. For the daily job, add these repository secrets. Use secrets, not variables, because GitHub hides secret values
   in public logs: `DELIVERY_REPO`, `DELIVERY_REPO_TOKEN` (reads that repo's releases), `R2_BUCKET`,
   `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (R2 edit), and optionally `SITE_FIELDS_PY`.

## What a release must hold

- one `SHA256SUMS*.txt` with the checksum of every asset
- one index ZIP with `ASSET_FILES*.csv` (`relative_path`, `sha256`) and `ID_DELIVERY_MANIFEST*.csv` (`ID`, then
  `<kind>_relative_path` and `<kind>_sha256` for `character`, `background` and `combined`)
- image ZIPs with `Images/IDnnnnn/nnnnn__<kind>.png`

Replacement deliveries may instead use a project-prefixed checksum file, `Metadata.zip` containing
`Metadata/Final_Asset_Manifest.json`, and `Batch_nn_first-last.zip` artwork archives. The JSON manifest lists
each `ID`, `layer`, `relative_path` and `SHA256`; paths are
`Batch_nn_first-last/Backgrounds|Characters|Combined/nnnnn__<kind>.png`. The updater validates the ID, layer,
range and checksum, requires all three layers, and converts that manifest into the same publishing contract.
It downloads only batches containing changed items and does not download `Review.zip`. Existing review notes
remain when the replacement manifest supplies no new notes.

The update refuses, and the site does not change, when a manifest drops a file, the two manifests disagree, a
row names another item's file, a file fails its checksum, or an image cannot be read.

A corrections-only release can replace files in the live manifest. Supply the selected ZIP, its
`<ZIP filename>.sha256` file, and a separate `FILE_INDEX.csv` with `ID`, `Layer`, `Replacement path`
(or `Relative path`), and `SHA256` columns. Each listed ID needs all three layers in the batch paths
above. The ZIP can hold those paths at its root or in a single folder named after the ZIP without
the extension. The updater keeps the full-delivery tag so the scheduled pull of that same release
leaves the corrections in place.

An alternate correction layout uses `File_Index.csv` with one row per ID and `ID`, `Character`,
`Background`, and `Combined` columns. Each layer path is `Images/IDnnnnn/nnnnn__<kind>.png`.
The updater checks the ZIP against its sidecar checksum, hashes each indexed layer, and skips reference
images under `Review/`.

In the repository secrets, set `CORRECTION_DELIVERY` to a JSON object with `repo`, `tag`, `archive`,
`baseline` (the full delivery currently live), and `count` (the number of IDs in the correction).
Set `CORRECTION_REPO_TOKEN` if the regular delivery token cannot read that repo. Dispatch **Pull the
artist's art** with **Overlay the configured correction delivery**. Select **Only report what changed**
for a preview without publishing. For the layered `File_Index.csv` format, the runner downloads the
ZIP during preview to check and hash the layers.

A selected-only final delivery can supply `Characters/`, `Backgrounds/` and `Combined/` folders
with the original ID filenames. Set `final_index` in `CORRECTION_DELIVERY` to the attached CSV
with `id`, `layer`, `file` and `sha256` columns. Set `final_choices` to an object keyed by ID,
with `number` and `label` for each approved option. The publisher verifies all indexed PNGs and
lists every final choice in that delivery’s gallery filter, including layers already on the site.
For a final delivery that attaches only a ZIP, use the publisher's checksum as `final_sha256`
in place of `final_index`. The runner verifies that digest, requires exactly one PNG for
each approved ID and layer, and computes the per-file hashes before any publish.

An options delivery puts the art on a password-protected page at `/options/<release tag>`.
The page groups alternatives by ID and opens each option's character, background and combined image at full size.
The importer checks the ZIP and all indexed layers, then publishes the page after its images and thumbnails.
The gallery catalog and review records are independent of the options page.

The options ZIP uses `Images/nnnnn/Option_XX/nnnnn__<kind>.png` and a sidecar named
`<ZIP filename>.sha256`. The release attaches a CSV with `id`, `option`, `label`, `layer`, `path`
and `sha256` columns, one row per layer. Files outside `Images/` are reference material.
Set the `OPTION_DELIVERY` Actions secret to a JSON object with `repo`, `tag`, `archive`, `index`,
`ids` and `options`. Set `OPTION_REPO_TOKEN` when the regular token lacks access.
Dispatch **Pull the artist's art** with **Publish the configured art options for review**.
Select **Only report what changed** to check the release and report its counts before publishing.
The Worker must be deployed with the options route before the page can be opened.

To publish approved choices as the default art, set the `OPTION_SELECTIONS` Actions secret to a
JSON object mapping IDs to their approved option numbers. Dispatch with **Publish reviewed art
choices as the default artwork**. Only selected IDs are overlaid on the existing catalog. The
same delivery remains available for comparing the original options.

In the gallery detail, **Download full-resolution PNG** saves the current layer. Background
comparisons and the options page also link to the original PNGs. Downloads use the gallery login.

## Project fields

The gallery shows extra facts and filters when items carry them: a delivery note, a chosen set, a provisional
background and others. `tools/site_fields.example.py` shows how a project copies them from its manifest. Copy it
to `tools/site_fields.py`, which is never committed. For the daily job, put that file's contents in the
`SITE_FIELDS_PY` secret.

## Run the update by hand

```bash
python3 -I tools/pull_update.py
```

That reports what changed and changes nothing. Add `--apply` to publish, or name a tag to use another release.

## Approved living photos

After the user signs off on a specific cut, upload only that final MP4 to the
review site's private art bucket as `approved-videos/NNNNN.mp4`, using the
five-digit pirate ID. From the configured review installation, substitute its
bucket name, the approved ID and the exact final file:

```bash
wrangler r2 object put <bucket>/approved-videos/<id>.mp4 \
  --remote --content-type video/mp4 --file <approved.mp4>
```

Open that pirate in the viewer to verify the still and the looping video together.
Clips outside this approved location stay in their draft review workflow. An
artwork update and a video approval are independent.

### Uploading with the video upload token

An agent or script can upload approved clips without Cloudflare credentials. Set a long random Worker
secret named `VIDEO_UPLOAD_TOKEN` (at least 32 URL-safe characters, separate from the review password):

```bash
mkdir -p ~/.config/art-drop-gateway &&
tmp="$(mktemp ~/.config/art-drop-gateway/upload-token.XXXXXX)" &&   # mktemp creates it with mode 600
python3 -c "import secrets; print(secrets.token_urlsafe(36), end='')" > "$tmp" &&
wrangler secret put VIDEO_UPLOAD_TOKEN --config site/wrangler.toml < "$tmp" &&
mv -f "$tmp" ~/.config/art-drop-gateway/upload-token   # only after the Worker has the new token
```

With `Authorization: Bearer <token>`, the Worker accepts only `/animation/<id>.mp4` and maps it to
`approved-videos/<id>.mp4`. Every other path with that token gets a 401. It can:

- `GET`/`HEAD` the clip, to check what is live.
- `PUT` a new clip. It needs `Content-Type: video/mp4`, `X-Content-SHA256: <hex>`, a body with the MP4
  `ftyp` marker, at most 64 MB, and a matching hash. The body streams to R2, and R2 checks the hash. A
  create is conditional, so an existing clip gets 409 unless the URL ends in `?replace=1`.
- `DELETE` the clip, as the rollback.

Writing the object is what adds the ID to `animated_ids`. Without the secret, the upload route refuses
every request.

`tools/upload-video.sh` wraps the route. It uploads, then downloads the live clip and compares SHA-256:

```bash
export REVIEW_SITE_URL=https://review.example.com
export REVIEW_UPLOAD_TOKEN_FILE=~/.config/art-drop-gateway/upload-token   # mode 600
tools/upload-video.sh 00042 approved.mp4             # refuses to overwrite
tools/upload-video.sh 00042 approved.mp4 --replace
tools/upload-video.sh --check 00042                 # prints the HTTP status; exits 0 for 200 or 404
tools/upload-video.sh --check 00042 approved.mp4    # also compare bytes
tools/upload-video.sh --delete 00042                 # rollback
```


## Mage symbol stills

For a mage with a matching entry in `meta/mage-art.json`, Combined opens the still with
symbols. Clean Still and Symbols are separate views and downloads. The registry contains
`revision` (16 lowercase hexadecimal characters) and `bases` (five-digit pirate IDs
mapped to their clean combined revision prefixes).

Upload `mage-art/<revision>/<ID>/combined.png`, `combined.webp` beside it, and the shared
`mage-art/<revision>/symbols.png` to private R2 before switching the registry. Build new
display files and switch the registry when changing a clean base. A missing or outdated
entry falls back to the current clean art.

## Tests

```bash
node --test tools/gallery_test.mjs
```

```bash
python3 -I tools/test_pull_update.py
```

```bash
cd site && node ../tools/site_test.mjs
```

The site test runs `wrangler dev` with `wrangler.example.toml` and made-up data.

## Limits

- One shared password and self-declared names. For per-person access, put Cloudflare Access in front.
- An item that is new to the site refuses. Import it with `tools/build.py --export` and `tools/upload.sh`.
- The Cloudflare API allows about 1,200 calls in 5 minutes, so a large update takes hours and spans several
  daily runs. An R2 S3 token with `aws s3 sync` is the way past that.
- GitHub pauses scheduled jobs in a repo with no commits for 60 days, and it emails a warning first.

## Art history

Publish the original layers under a versioned `r/<revision>/` prefix and publish the
archive page through `/options/<slug>` before enabling the gallery controls. Store
`meta/art-history.json` in private R2 with an `archive` slug and an `originals` map from
five-digit ID to that versioned prefix. Each entry needs the original combined, character,
and background PNGs. The gallery shows an Art History filter and Current / Original
controls for those IDs. Reviews are saved against the current art.

Keep the original and previous-live versions in the private correction release alongside
the new delivery. Archive views and downloads do not change the catalog. To restore an
earlier image, publish its layers through the correction workflow.
