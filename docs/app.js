// Where the photos are kept until the friend finishes. GitHub Pages can't store anything, so the page
// on github.io sends them to the deployed Cloudflare Worker.
const STORAGE_FOR_GITHUB = "https://jauhbooth.zarif-zakwan.workers.dev";
const STORAGE = location.hostname.endsWith("github.io") ? STORAGE_FOR_GITHUB : location.origin;

const SHOTS = 6;
// One frame of the print holds both people. Each person's tile is 70% of its width, so they overlap in the middle.
const FRAME = { w: 720, h: 680 };
const TILE = { w: 504, h: 680 };
const PAPERS = {
  black: { bg: "#131417", ink: "#f4f1ea", label: "Black film" },
  white: { bg: "#ffffff", ink: "#131417", label: "White" },
  blue:  { bg: "#2358c8", ink: "#ffffff", label: "Blue" },
  pink:  { bg: "#f9b3cb", ink: "#5a1230", label: "Pink" },
};
const FILMS = { mono: "Black & white", colour: "Colour", warm: "Warm" };
const HINTS = {
  a: ["Smile at the camera", "Chin on your hand", "Lean right, heads together", "Half a heart on your right", "Pull a silly face", "Last one, do anything"],
  b: ["Smile at the camera", "Chin on your hand", "Lean left, heads together", "Half a heart on your left", "Pull a silly face", "Last one, do anything"],
};

const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const state = {
  side: "a",                       // a = starts the print (left), b = the friend (right)
  id: null,
  booth: null,                     // what the server sent for this link
  mine: Array(SHOTS).fill(null),   // my photos, as JPEG data URLs
  paper: "black",
  film: "mono",
  stream: null,
  shooting: false,
  match: null,                     // the friend's view of the photo to pose next to
  file: null,                      // the finished strip, ready to save
};

/* ---------- views ---------- */

function show(view) {
  for (const section of document.querySelectorAll(".view")) section.hidden = section.id !== view;
  if (view !== "booth") stopCamera();
  scrollTo(0, 0);
}

const RELOAD = "#reload";

function notice(title, text, action, href = "./") {
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  $("notice-action").textContent = action ?? "";
  $("notice-action").hidden = !action;
  $("notice-action").href = href;
  $("notice-action").onclick = (event) => { if (href === RELOAD) { event.preventDefault(); location.reload(); } };
  show("notice");
}

/* ---------- server ---------- */

async function api(path, options = {}) {
  if (!STORAGE) throw new Error("no-storage");
  const response = await fetch(`${STORAGE}/api/booth${path}`, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error ?? "failed"), { status: response.status });
  return data;
}
const post = (path, body) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// Remembers which strips were started on this phone, so the starter sees "waiting" and not the camera.
const hostToken = {
  get: (id) => { try { return localStorage.getItem(`jauh:${id}`); } catch { return null; } },
  set: (id, token) => { try { localStorage.setItem(`jauh:${id}`, token); } catch { /* private mode */ } },
  drop: (id) => { try { localStorage.removeItem(`jauh:${id}`); } catch { /* private mode */ } },
};

/* ---------- cutting people out of their room ---------- */

const makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });
const MASK = { w: 252, h: 340 };
const small = makeCanvas(MASK.w, MASK.h);

let segmenter = null;
let segmenterLoad = null;
function loadSegmenter() {
  segmenterLoad ??= (async () => {
    const { FilesetResolver, ImageSegmenter } = await import("./vendor/vision_bundle.mjs");
    segmenter = await ImageSegmenter.createFromOptions(await FilesetResolver.forVisionTasks(new URL("vendor/wasm", document.baseURI).href), {
      baseOptions: { modelAssetPath: new URL("vendor/selfie_segmenter.tflite", document.baseURI).href, delegate: "CPU" },
      runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
    });
  })();
  segmenterLoad.catch(() => { segmenterLoad = null; }); // lets a retry download it again
  return segmenterLoad;
}

// White where the person is, see-through elsewhere. Fades at the inner edge so an arm never ends in a hard line.
// Returns null when nobody is found, so the photo keeps the room instead of coming out empty.
function maskOf(tile, side) {
  small.getContext("2d", { willReadFrequently: true }).drawImage(tile, 0, 0, MASK.w, MASK.h);
  const mask = makeCanvas(MASK.w, MASK.h);
  let covered = 0;
  segmenter.segmentForVideo(small, performance.now(), (result) => {
    const sure = result.confidenceMasks[0].getAsFloat32Array();
    const picture = new ImageData(MASK.w, MASK.h);
    for (let i = 0; i < sure.length; i++) {
      const x = i % MASK.w;
      const inner = Math.min(1, (side === "a" ? MASK.w - 1 - x : x) / 24);
      const t = Math.min(1, Math.max(0, (sure[i] - 0.35) / 0.4));
      if (t > 0.5) covered++;
      picture.data.fill(255, i * 4, i * 4 + 3);
      picture.data[i * 4 + 3] = 255 * t * t * (3 - 2 * t) * inner;
    }
    mask.getContext("2d").putImageData(picture, 0, 0);
  });
  return covered > MASK.w * MASK.h * 0.05 ? mask : null;
}

// Crops the middle of a picture to one tile.
function tileOf(source, width, height, mirror) {
  const tile = makeCanvas(TILE.w, TILE.h);
  const ctx = tile.getContext("2d");
  const scale = Math.max(TILE.w / width, TILE.h / height);
  if (mirror) { ctx.translate(TILE.w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(source, (TILE.w - width * scale) / 2, (TILE.h - height * scale) / 2, width * scale, height * scale);
  return tile;
}

const wantsCutout = () => segmenter && $("cutout").checked;

function cutOut(tile, mask) {
  const ctx = tile.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(mask, 0, 0, TILE.w, TILE.h);
  return tile;
}

// A cut-out photo is saved as one tall JPEG: the person on plain grey on top, their outline below.
// JPEG has no transparency, and this way the room behind them never leaves the phone.
function photoOf(source, width, height, mirror) {
  const tile = tileOf(source, width, height, mirror);
  const mask = wantsCutout() ? maskOf(tile, state.side) : null;
  if (!mask) return tile.toDataURL("image/jpeg", 0.88);
  const both = makeCanvas(TILE.w, TILE.h * 2);
  const ctx = both.getContext("2d");
  ctx.fillStyle = "#dddcd8";
  ctx.fillRect(0, 0, TILE.w, TILE.h);
  ctx.drawImage(cutOut(tile, mask), 0, 0);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, TILE.h, TILE.w, TILE.h);
  ctx.drawImage(mask, 0, TILE.h, TILE.w, TILE.h);
  return both.toDataURL("image/jpeg", 0.88);
}

/* ---------- drawing the print ---------- */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image"));
    image.src = src;
  });
}

// Turns a saved photo back into something to place in a frame: { picture, cut }.
async function spriteOf(src) {
  const image = await loadImage(src);
  if (image.naturalHeight < image.naturalWidth * 2) return { picture: image, cut: false };
  const tile = makeCanvas(TILE.w, TILE.h);
  const outline = makeCanvas(TILE.w, TILE.h);
  tile.getContext("2d").drawImage(image, 0, 0);
  const ctx = outline.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, -TILE.h);
  const pixels = ctx.getImageData(0, 0, TILE.w, TILE.h);
  for (let i = 0; i < pixels.data.length; i += 4) pixels.data[i + 3] = pixels.data[i];
  ctx.putImageData(pixels, 0, 0);
  return { picture: cutOut(tile, outline), cut: true };
}

// Fills a frame-sized canvas with one photo that has both people in it.
function drawFrame(ctx, a, b) {
  const { w, h } = FRAME;
  const wall = ctx.createRadialGradient(w / 2, h * 0.38, 60, w / 2, h * 0.5, w * 0.78);
  wall.addColorStop(0, "#f0efec");
  wall.addColorStop(0.6, "#dddcd8");
  wall.addColorStop(1, "#aaa9a5");
  ctx.fillStyle = wall;
  ctx.fillRect(0, 0, w, h);
  [a, b].forEach((sprite, column) => {
    const x = column * (w - TILE.w);
    if (!sprite) { // an empty seat
      ctx.fillStyle = "rgb(90 92 100 / .22)";
      ctx.beginPath();
      ctx.arc(x + TILE.w / 2, 290, 98, 0, Math.PI * 2);
      ctx.moveTo(x + TILE.w / 2 - 185, h);
      ctx.ellipse(x + TILE.w / 2, h, 185, 260, 0, Math.PI, 0);
      ctx.fill();
    } else if (sprite.cut) {
      ctx.save();
      ctx.shadowColor = "rgb(20 20 24 / .24)";
      ctx.shadowBlur = 22;
      ctx.shadowOffsetY = 8;
      ctx.drawImage(sprite.picture, x, 0);
      ctx.restore();
    } else { // room kept: the photo fills exactly half the frame
      ctx.drawImage(sprite.picture, (TILE.w - w / 2) / 2, 0, w / 2, h, column * w / 2, 0, w / 2, h);
    }
  });
}

// Done per pixel because Safari has long lacked canvas filters.
function applyFilm(ctx, w, h, film) {
  if (film === "colour") return;
  const picture = ctx.getImageData(0, 0, w, h);
  const d = picture.data;
  for (let i = 0; i < d.length; i += 4) {
    const grey = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    if (film === "mono") {
      d[i] = d[i + 1] = d[i + 2] = (grey - 128) * 1.12 + 132;
    } else {
      d[i] = d[i] * 0.88 + grey * 0.12 + 16;
      d[i + 1] = d[i + 1] * 0.88 + grey * 0.12 + 5;
      d[i + 2] = d[i + 2] * 0.8 + grey * 0.1 + 6;
    }
  }
  ctx.putImageData(picture, 0, 0);
}

async function drawStrip(canvas, { a, b, paper, film, names, date }) {
  const edge = 92, top = 54, gap = 34;
  const width = edge * 2 + FRAME.w * 2 + gap;
  const height = top * 2 + FRAME.h * 3 + gap * 2;
  const look = PAPERS[paper] ?? PAPERS.black;
  const title = names.filter(Boolean).join(" + ") || "Jauh Booth";
  const day = new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

  const load = (side) => Promise.all(Array.from({ length: SHOTS }, (_, i) => (side?.[i] ? spriteOf(side[i]) : null)));
  const [left, right] = await Promise.all([load(a), load(b)]);
  await document.fonts.load('700 36px "Onest"', title + day).catch(() => {});

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const frame = makeCanvas(FRAME.w, FRAME.h);
  const frameCtx = frame.getContext("2d", { willReadFrequently: film !== "colour" });
  ctx.fillStyle = look.bg;
  ctx.fillRect(0, 0, width, height);

  for (let i = 0; i < SHOTS; i++) {
    const x = edge + (i % 2) * (FRAME.w + gap);
    const y = top + Math.floor(i / 2) * (FRAME.h + gap);
    drawFrame(frameCtx, left[i], right[i]);
    applyFilm(frameCtx, FRAME.w, FRAME.h, film);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, FRAME.w, FRAME.h, 6);
    ctx.clip();
    ctx.drawImage(frame, x, y);
    ctx.restore();
  }

  // Film-edge print, running down both sides.
  ctx.fillStyle = look.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const edgeText = (text, x, y) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 2);
    ctx.font = '700 36px "Onest", system-ui, sans-serif';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };
  edgeText("▶ 01", edge / 2, 230);
  edgeText(day, edge / 2, height / 2);
  edgeText("▶ 05", edge / 2, height - 230);
  edgeText("▶ 02", width - edge / 2, 230);
  edgeText(title, width - edge / 2, height / 2);
  edgeText("▶ 06", width - edge / 2, height - 230);

  if (paper === "black") { // warm light leaking onto the film
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    for (const [x, y, r, colour] of [[width, 120, 760, "214 98 30"], [0, height * 0.42, 620, "150 62 22"], [width * 0.7, height, 560, "120 70 26"]]) {
      const leak = ctx.createRadialGradient(x, y, 0, x, y, r);
      leak.addColorStop(0, `rgb(${colour} / .5)`);
      leak.addColorStop(1, `rgb(${colour} / 0)`);
      ctx.fillStyle = leak;
      ctx.fillRect(0, 0, width, height);
    }
    ctx.restore();
  }
}

const stripOf = (booth) => ({
  a: booth.a, b: booth.b, paper: booth.paper, film: booth.film,
  names: [booth.hostName, booth.friendName], date: booth.createdAt,
});

/* ---------- camera ---------- */

function stopCamera() {
  state.stream?.getTracks().forEach((track) => track.stop());
  state.stream = null;
  $("video").srcObject = null;
}

async function openBooth() {
  show("booth");
  $("booth-error").textContent = "";
  $("stage").dataset.side = state.side;
  $("live").classList.toggle("mono", (state.booth?.film ?? state.film) === "mono");
  $("shoot").disabled = $("pick").disabled = true;
  $("hint").textContent = "Setting up the camera…";
  const next = state.mine.findIndex((photo) => !photo);
  await aim(next === -1 ? 0 : next);
  drawFrame($("live").getContext("2d"), ...pair(null));

  const backdrop = Promise.race([loadSegmenter(), wait(30000).then(() => { throw new Error("slow"); })])
    .then(() => true, () => false);
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("unsupported");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false,
    });
    if ($("booth").hidden) { stream.getTracks().forEach((track) => track.stop()); return; }
    stopCamera();
    state.stream = stream;
    $("video").srcObject = stream;
    await $("video").play();
    live();
  } catch (error) {
    $("booth-error").textContent =
      error.name === "NotAllowedError" ? "Allow the camera for this site in your browser settings, then reload the page. You can also use saved photos."
      : error.name === "NotReadableError" ? "Another app is using the camera. Close it, then reload the page."
      : "This browser can't open the camera. Open the link in Chrome or Safari, or use saved photos.";
  }

  if (state.stream) $("hint").textContent = "Setting up the backdrop…";
  const ready = await backdrop;
  if ($("booth").hidden) return;
  $("cutout").disabled = !ready;
  if (!ready) {
    $("cutout").checked = false;
    if (state.stream) $("booth-error").textContent = "The shared backdrop didn't load, so your room will show. Reload the page to try again.";
  }
  $("pick").disabled = false;
  $("shoot").disabled = !state.stream;
  $("hint").textContent = state.stream ? "Sit back so your shoulders fit, then press the red button" : "The camera isn't on";
}

// Puts my sprite and the friend's in left, right order.
const pair = (mine) => (state.side === "a" ? [mine, null] : [state.match, mine]);

function live() {
  if (!state.stream) return;
  const video = $("video");
  if (video.videoWidth) {
    const tile = tileOf(video, video.videoWidth, video.videoHeight, true);
    const mask = wantsCutout() ? maskOf(tile, state.side) : null;
    drawFrame($("live").getContext("2d"), ...pair({ picture: mask ? cutOut(tile, mask) : tile, cut: Boolean(mask) }));
  }
  requestAnimationFrame(live);
}

// Points the booth at shot i: highlights its slot and, for the friend, shows the photo to match.
async function aim(i) {
  $("film").replaceChildren(...state.mine.map((photo, n) => {
    const slot = document.createElement("li");
    if (photo) slot.style.backgroundImage = `url(${photo})`;
    slot.classList.toggle("now", n === i);
    return slot;
  }));
  if (state.side === "b") state.match = await spriteOf(state.booth.a[i]);
}

async function shoot() {
  if (state.shooting) return;
  state.shooting = true;
  $("shoot").disabled = $("pick").disabled = true;
  const seconds = Number(document.querySelector('input[name="timer"]:checked').value);
  const video = $("video");
  try {
    for (let i = 0; i < SHOTS; i++) {
      if (state.mine[i]) continue;
      await aim(i);
      $("hint").textContent = HINTS[state.side][i];
      for (let left = seconds; left > 0; left--) {
        $("count").textContent = left;
        await wait(1000);
      }
      $("count").textContent = "";
      if (!state.stream?.active || !video.videoWidth) throw new Error("camera-lost");
      state.mine[i] = photoOf(video, video.videoWidth, video.videoHeight, true);
      $("flash").classList.remove("go");
      void $("flash").offsetWidth; // restarts the animation
      $("flash").classList.add("go");
      aim(i);
      await wait(1100);
    }
    openReview();
  } catch {
    $("count").textContent = "";
    $("booth-error").textContent = "The camera stopped. Reload the page to try again, or use saved photos.";
  } finally {
    state.shooting = false;
    $("pick").disabled = false;
    $("shoot").disabled = !state.stream?.active;
  }
}

async function usePicked(files) {
  $("booth-error").textContent = "";
  for (const file of files) {
    const slot = state.mine.findIndex((photo) => !photo);
    if (slot === -1) break;
    const url = URL.createObjectURL(file);
    try {
      const image = await loadImage(url);
      state.mine[slot] = photoOf(image, image.naturalWidth, image.naturalHeight, false);
    } catch {
      $("booth-error").textContent = `${file.name} couldn't be opened. Try a JPG or PNG.`;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const missing = state.mine.filter((photo) => !photo).length;
  if (!missing) return openReview();
  await aim(state.mine.findIndex((photo) => !photo));
  $("hint").textContent = missing === 1 ? "1 more photo to go" : `${missing} more photos to go`;
}

/* ---------- checking the photos ---------- */

function previewData() {
  const name = $("name").value.trim();
  return state.side === "a"
    ? { a: state.mine, b: null, paper: state.paper, film: state.film, names: [name], date: Date.now() }
    : { ...stripOf(state.booth), b: state.mine, names: [state.booth.hostName, name] };
}

let drawing = Promise.resolve();
const redraw = () => { drawing = drawing.then(() => drawStrip($("review-strip"), previewData())).catch(() => {}); };

function openReview() {
  $("review-title").textContent = state.side === "a" ? "Your side is done." : "Both sides are in.";
  $("send").textContent = state.side === "a" ? "Get the link for my friend" : "Finish the strip";
  $("style-fields").hidden = state.side === "b";
  $("send-error").textContent = "";
  $("retakes").replaceChildren(...state.mine.map((photo, i) => {
    const button = document.createElement("button");
    button.style.backgroundImage = `url(${photo})`;
    button.setAttribute("aria-label", `Retake photo ${i + 1}`);
    button.onclick = () => { state.mine[i] = null; openBooth(); };
    return button;
  }));
  show("review");
  redraw();
}

async function send() {
  const button = $("send");
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Uploading…";
  $("send-error").textContent = "";
  const name = $("name").value.trim();
  try {
    if (state.side === "a") {
      const { id, token } = await post("", { photos: state.mine, name, paper: state.paper, film: state.film });
      hostToken.set(id, token);
      state.id = id;
      history.pushState(null, "", `#${id}`);
    } else {
      await post(`/${state.id}/finish`, { photos: state.mine, name });
    }
    await openLink();
  } catch (error) {
    if (error.status === 409) return notice("Someone already finished this strip.", "You can still open it and save it.", "See the strip", RELOAD);
    if (error.status === 404) return expired();
    $("send-error").textContent = !STORAGE ? "Sending to a friend isn't switched on yet. This page is still being set up."
      : error.status === 429
      ? "Too many uploads at once. Wait a minute, then try again."
      : "Your photos didn't upload. Check your connection and try again.";
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/* ---------- link, waiting, result ---------- */

// The id sits after the #, which browsers never send to the server hosting the page.
const linkFor = () => `${location.origin}${location.pathname}#${state.id}`;
const expired = () => notice("This strip is gone.", "Photos are deleted 7 days after the strip was started, or when the person who started it deletes them.", "Start a new strip");

async function openLink() {
  try {
    state.booth = await api(`/${state.id}`);
  } catch (error) {
    if (error.status === 404) return expired();
    return notice("The strip didn't load.", "Check your connection and try again.", "Try again", RELOAD);
  }
  if (state.booth.done) return openResult();
  if (hostToken.get(state.id)) return openShare();
  state.side = "b";
  $("invite-title").textContent = state.booth.hostName ? `${state.booth.hostName} left a space for you.` : "Your friend left a space for you.";
  show("invite");
  drawStrip($("invite-strip"), stripOf(state.booth));
}

function openShare() {
  const text = `I took my half of our photo strip. Take yours here: ${linkFor()}`;
  $("link").value = linkFor();
  $("whatsapp").href = `https://wa.me/?text=${encodeURIComponent(text)}`;
  $("share-native").hidden = !navigator.share;
  $("share-native").onclick = () => navigator.share({ text }).catch(() => {});
  show("share");
  drawStrip($("share-strip"), stripOf(state.booth));
  pollUntilDone(state.id);
}

let polling = null;
function pollUntilDone(id) {
  clearInterval(polling);
  const check = async () => {
    if (state.id !== id || $("share").hidden) return clearInterval(polling);
    if (document.hidden) return;
    try {
      const { done } = await api(`/${id}/status`);
      if (done) { clearInterval(polling); await openLink(); }
    } catch (error) {
      if (error.status === 404) { clearInterval(polling); expired(); }
    }
  };
  polling = setInterval(check, 5000);
  check();
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("share").hidden) pollUntilDone(state.id); });

const isApple = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

async function openResult() {
  const canvas = document.createElement("canvas");
  await drawStrip(canvas, stripOf(state.booth));
  const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.92));
  // Built now, not on tap: iOS only opens the share sheet straight from a tap.
  state.file = new File([blob], `jauh-booth-${state.id.slice(0, 5)}.jpg`, { type: "image/jpeg" });
  $("result-strip").src = URL.createObjectURL(blob);
  $("save-note").textContent = isApple ? "Choose “Save Image” in the menu that opens." : "";
  $("save-note").hidden = !isApple;

  const qr = qrcode(0, "M");
  qr.addData(linkFor());
  qr.make();
  $("qr").innerHTML = qr.createSvgTag({ cellSize: 2, margin: 8, scalable: true });
  const until = new Date(state.booth.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  $("expiry").textContent = `The link and QR code work until ${until}. Save the strip before then.`;
  $("result-delete").hidden = !hostToken.get(state.id);
  show("result");
}

async function save() {
  if (isApple && navigator.canShare?.({ files: [state.file] })) {
    try { await navigator.share({ files: [state.file] }); return; }
    catch (error) { if (error.name === "AbortError") return; }
  }
  const link = document.createElement("a");
  link.href = $("result-strip").src;
  link.download = state.file.name;
  link.click();
  $("save-note").hidden = false;
  $("save-note").textContent = "Saved. On a phone, look in your gallery under Downloads.";
}

async function copyLink(button) {
  try {
    await navigator.clipboard.writeText(linkFor());
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => { button.textContent = "Copy link"; }, 1800);
}

async function deletePhotos() {
  $("confirm").close();
  try {
    await api(`/${state.id}`, { method: "DELETE", headers: { "X-Host-Token": hostToken.get(state.id) ?? "" } });
    hostToken.drop(state.id);
    notice("Photos deleted.", "The link no longer works.", "Start a new strip");
  } catch {
    notice("The photos weren't deleted.", "Check your connection and try again.", "Go back", RELOAD);
  }
}

/* ---------- home page example ---------- */

function person(side, i) {
  const a = side === "a";
  const skin = a ? "#aaa49e" : "#d3cdc7";
  const dark = "#17181b";
  const lean = [0, a ? -4 : 5, a ? 11 : -11, 0, a ? -9 : 8, a ? 6 : 10][i];
  const line = `fill="none" stroke="${dark}" stroke-width="5" stroke-linecap="round"`;
  const eyes = i === 4 && a ? `<path d="M76 128h16M112 122l12 6-12 6" ${line}/>`
    : i === 2 && !a ? `<path d="M74 128q8-9 16 0M110 128q8-9 16 0" ${line}/>`
    : `<circle cx="83" cy="126" r="5" fill="${dark}"/><circle cx="117" cy="126" r="5" fill="${dark}"/>`;
  const mouth = i === 4
    ? `<path d="M82 146h36a18 18 0 0 1-36 0z" fill="${dark}"/><path d="M92 156h16v8a8 8 0 0 1-16 0z" fill="#eee"/>`
    : `<path d="M84 147q16 15 32 0" ${line}/>`;
  const head = a
    ? `<circle cx="100" cy="130" r="50" fill="${skin}"/><path d="M48 128c-4-50 28-66 56-64 32 2 52 26 47 62-8-20-22-30-40-31-24-1-50 8-63 33z" fill="${dark}"/>`
    : `<path d="M100 62c-42 0-62 34-60 76 1 40 14 78 60 78s59-38 60-78c2-42-18-76-60-76z" fill="#62646b"/><ellipse cx="100" cy="130" rx="42" ry="47" fill="${skin}"/>`;
  const heart = i === 3 // each person makes half a heart where they meet
    ? `<g transform="${a ? "" : "translate(340) scale(-1 1)"}" fill="none" stroke="${skin}" stroke-linecap="round"><path d="M134 236L98 330" stroke-width="20"/><path d="M168 206c-8-20-40-20-40 8 0 22 22 34 40 50" stroke-width="15"/></g>`
    : "";
  return `<g class="${a ? "" : "friend"}"><g transform="translate(${a ? 0 : 140} 22) rotate(${lean} 100 300)"><path d="M18 330c0-96 30-128 82-128s82 32 82 128z" fill="${a ? "#2b2d33" : dark}"/><rect x="82" y="165" width="36" height="48" rx="16" fill="${skin}"/>${head}${eyes}${mouth}</g>${heart}</g>`;
}

function drawDemo() {
  $("demo").innerHTML = Array.from({ length: SHOTS }, (_, i) =>
    `<svg viewBox="0 0 340 320"><rect width="340" height="320" fill="#e4e3e0"/>${person("a", i)}${person("b", i)}</svg>`).join("");
  [...$("demo").children].forEach((frame, i) => frame.style.setProperty("--i", i));
}

/* ---------- start ---------- */

function choices(host, name, options, current, onPick) {
  for (const [value, option] of Object.entries(options)) {
    const label = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "radio", name, value, checked: value === current });
    const face = document.createElement("span");
    if (option.bg) { face.style.background = option.bg; input.setAttribute("aria-label", option.label); }
    else face.textContent = option;
    input.onchange = () => { onPick(value); redraw(); };
    label.append(input, face);
    host.append(label);
  }
}
choices($("paper"), "paper", PAPERS, state.paper, (value) => { state.paper = value; });
choices($("filmstock"), "film", FILMS, state.film, (value) => { state.film = value; });

$("start").onclick = () => { state.side = "a"; openBooth(); };
$("join").onclick = openBooth;
$("shoot").onclick = shoot;
$("pick").onclick = () => $("files").click();
$("files").onchange = async (event) => { await usePicked([...event.target.files]); event.target.value = ""; };
$("name").oninput = redraw;
$("send").onclick = send;
$("save").onclick = save;
$("link").onfocus = (event) => event.target.select();
$("confirm-yes").onclick = deletePhotos;
$("confirm-no").onclick = () => $("confirm").close();
for (const button of document.querySelectorAll("[data-copy]")) button.onclick = () => copyLink(button);
for (const button of document.querySelectorAll("[data-delete]")) button.onclick = () => $("confirm").showModal();
addEventListener("popstate", () => location.reload());

const match = location.hash.match(/^#([A-Za-z0-9]{16})$/);
if (match) {
  state.id = match[1];
  notice("Opening the strip…", "");
  openLink();
} else if (location.hash.length > 1) {
  notice("This link isn't complete.", "Ask your friend to copy the whole link and send it again.", "Start a new strip");
} else {
  drawDemo();
  show("home");
}
