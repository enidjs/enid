# Uploads

Images for the site are uploaded to the server, re-made there, and stored by their content. A stored file is not published: it is served once a published version has an **asset node** for it, which a change set adds like any other node.

## Uploading

```bash
curl -X POST https://example.com/_enid/api/uploads \
  -H "Authorization: Bearer $ENID_TOKEN" -H "Content-Type: image/jpeg" \
  --data-binary @team.jpg
```

The body is the file itself, at most 10 MB. The answer:

```json
{
  "sha256": "9f2c…",
  "type": "image/jpeg",
  "width": 1600,
  "height": 900,
  "bytes": 184233,
  "url": "/_enid/assets/9f2c….jpg",
  "asset": { "op": "createNode", "nodeId": "asset:9f2c…", "type": "asset", "data": { "blob": "9f2c…", "type": "image/jpeg", "width": 1600, "height": 900 } }
}
```

Uploading needs `pages.write` and is refused while the project is frozen. A person uploads: a connected agent is refused (`upload_needs_person`), because an upload is not a change set that could wait for approval. It can propose a page that uses a file you uploaded. Each upload is audited by the file's hash.

## What happens to the file

- **Only raster images**: JPEG, PNG, GIF, WebP, and AVIF, recognized by their first bytes, never by their name or `Content-Type`. SVG, HTML, XML, and PDF are refused, since they can carry script: export the image as PNG or WebP.
- **Re-encoded** on the server (with `sharp`): the orientation is applied, all metadata is removed (camera, GPS, comments), and anything after the image data is dropped. GIF is stored as PNG (its first frame). Images larger than 4096 pixels on a side are scaled down; images over about 50 megapixels are refused before they are decoded.
- **Stored by content**: the same image uploaded twice is stored once. Stored files are never changed or deleted by the app.

Uploads need the `sharp` package on the server. Next.js apps have it already; otherwise `pnpm add sharp`.

## Using it on a page

Propose the `asset` operation from the answer, together with the page change that uses the file's `url`:

```json
{
  "intent": "Add the team photo",
  "ops": [
    { "op": "createNode", "nodeId": "asset:9f2c…", "type": "asset", "data": { "blob": "9f2c…", "type": "image/jpeg", "width": 1600, "height": 900 } },
    { "op": "setProp", "nodeId": "about", "instanceId": "photo", "prop": "src", "value": "/_enid/assets/9f2c….jpg" }
  ]
}
```

- An asset node must name a file uploaded to this project, with the type and size the upload returned. It may add `alt`.
- A page or composite may link to `/_enid/assets/…` only for an asset in the version. Removing an asset that a page still links to is refused, naming the page.
- `GET /_enid/assets/<sha256>.<ext>` serves the file only when the version being shown (the published one, or your preview) has its asset node; otherwise it is a 404, even if the file is stored. Files are served as the type they were stored with, `nosniff`, sandboxed if opened directly, and cached for a year (the URL is the content).
