// The page of the visual shell. It holds no secret: the token it reads from the page only lets it
// read the pictures, and the log in the humanified view. No template literals, kept easy to scan.
(function () {
  var body = document.body;
  var aiId = body.dataset.ai;
  var mode = body.dataset.mode;
  var token = body.dataset.token;
  var app = document.getElementById("app");
  var FRAME_MS = 33;
  var LOG_MS = 900;
  var LOG_LINES = 14;
  var STALE_MS = 4000;
  var TAP_WARNING_MS = 10000;

  var state = { map: null, ui: {}, followed: null, cameras: [], selected: null, log: [], lastSeq: 0, lastFrameAt: 0, lastStatus: "NO SIGNAL" };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function get(path) {
    return fetch("/api/ai/" + aiId + path, { headers: { "X-View-Token": token }, cache: "no-store" })
      .then(function (response) { if (!response.ok) throw new Error(String(response.status)); return response.json(); });
  }

  var picture = el("img", "picture");
  picture.alt = "";
  var lens = el("div", "lens");
  lens.appendChild(picture);
  app.appendChild(lens);

  var cameraTitle = el("h1");
  var cameraSub = el("div", "sub");
  var statusIcon = el("div", "icon", "◎");
  var statusBig = el("div", "big");
  var statusSmall = el("div", "small", "System activated");
  // The kinds of thing the AI does, as tiles. A tile appears when used and goes again; the latest one is lit.
  var ACTIVITY_TILES = { camera: "CAM", listen: "MIC", scan: "ENV", zoom: "ZOOM", voice: "VOX", command: "CMD", override: "KEY", map: "MAP" };
  var tiles = el("div", "tiles");
  var tileOf = {};
  Object.keys(ACTIVITY_TILES).forEach(function (kind) {
    tileOf[kind] = el("div", "tile", ACTIVITY_TILES[kind]);
    if (kind === "map") { tileOf[kind].onclick = function () { switchMap(); }; tileOf[kind].title = "Show or hide the minimap"; }
    tiles.appendChild(tileOf[kind]);
  });
  var statusDetail = el("div", "detail");
  var topLeft = el("div", "panel tl");
  var rec = el("div", "rec");
  rec.appendChild(el("i"));
  rec.appendChild(el("span", "", "REC."));
  var status = el("div", "status");
  var statusText = el("div");
  statusText.appendChild(statusBig);
  statusText.appendChild(statusSmall);
  status.appendChild(statusIcon);
  status.appendChild(statusText);
  [cameraTitle, rec, cameraSub, tiles, status, statusDetail].forEach(function (node) { topLeft.appendChild(node); });
  app.appendChild(topLeft);

  var brand = el("div", "brand");
  var logo = document.createElement("img");
  logo.src = "/brand/ctznos-wordmark.svg";
  logo.alt = "";
  logo.onerror = function () { logo.remove(); };
  brand.appendChild(logo);
  app.appendChild(brand);

  var readout = el("div", "panel br");
  var readoutBig = el("strong");
  var readoutSmall = el("span");
  readout.appendChild(readoutBig);
  readout.appendChild(readoutSmall);
  app.appendChild(readout);

  // The faces are drawn over the part of the area the picture really covers, so their shares line up with it.
  var faceLayer = el("div", "faces");
  app.appendChild(faceLayer);

  var noSignal = el("div", "nosignal");
  var noSignalText = el("div", "", "No signal");
  noSignalText.appendChild(el("small", "", "The AI has no camera open"));
  noSignal.appendChild(noSignalText);
  app.appendChild(noSignal);

  var tabs = el("div", "tabs");
  app.appendChild(tabs);

  var logList = null;
  var logPanel = null;
  if (mode === "humanified") {
    var tap = el("div", "tap", "Humanified tap · the AI cannot see this");
    app.appendChild(tap);
    // The warning is for the first moments only, so it does not sit on the picture for the whole visit.
    setTimeout(function () { tap.remove(); }, TAP_WARNING_MS);
    logPanel = el("div", "panel log");
    var logTitle = el("button", "log-title", "Analyzing shell [L]");
    logTitle.onclick = toggleLog;
    logPanel.appendChild(logTitle);
    logList = el("ol");
    logPanel.appendChild(logList);
    logPanel.classList.add("closed");
    app.appendChild(logPanel);
  }

  var hints = el("div", "hints", mode === "humanified"
    ? "L shell · 1-9 camera · F fullscreen · H hide panels"
    : "1-9 camera · F fullscreen · H hide panels");
  app.appendChild(hints);

  function toggleLog() { if (logPanel) logPanel.classList.toggle("closed"); }

  function selectCamera(position) {
    var camera = state.cameras[position];
    if (!camera) return;
    state.selected = camera.deviceId;
    render();
  }

  document.addEventListener("keydown", function (event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    var key = event.key.toLowerCase();
    if (key === "l") toggleLog();
    else if (key === "f") { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); }
    else if (key === "h") app.classList.toggle("bare");
    else if (key >= "1" && key <= "9") selectCamera(Number(key) - 1);
  });


  var KNOWN_COLOR = "#f2c600";
  var UNKNOWN_COLOR = "#f4f4f5";
  var ALERT_RED = "#c1121f";
  var PHOTO_SIZE = 0.2;
  var TEXT_COLUMN = 0.46;
  var HEADER_ROW = 0.042;
  var NAME_ROW = 0.054;
  var FACT_ROW = 0.042;
  var GAP = 0.008;
  var MOSAIC_BLOCKS = 8;
  var MOSAIC_STEP_MS = 150;
  var MAX_MOSAIC_GRAY = 200;

  var photos = {};
  var mosaics = [];

  function photoUrl(personId) {
    if (photos[personId] !== undefined) return photos[personId];
    photos[personId] = "";
    fetch("/api/ai/" + aiId + "/view/photo/" + personId, { headers: { "X-View-Token": token } })
      .then(function (response) { if (!response.ok) throw new Error("no photo"); return response.blob(); })
      // A data URL: the content security policy of the site allows those for images, and blocks blob URLs.
      .then(readAsDataUrl)
      .then(function (url) { photos[personId] = url; })
      .catch(function () { photos[personId] = "none"; });
    return "";
  }

  function readAsDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function strip(text, height, unit, style) {
    var node = el("div", "strip " + (style || ""), "");
    node.style.height = height * unit + "px";
    node.style.fontSize = height * unit * 0.6 + "px";
    node.style.lineHeight = height * unit + "px";
    node.style.padding = "0 " + height * unit * 0.2 + "px";
    var span = el("span", "", text);
    node.appendChild(span);
    return node;
  }

  function drawMosaic(canvas) {
    var size = canvas.width;
    var block = size / MOSAIC_BLOCKS;
    var context = canvas.getContext("2d");
    for (var row = 0; row < MOSAIC_BLOCKS; row++) {
      for (var column = 0; column < MOSAIC_BLOCKS; column++) {
        var gray = Math.floor(Math.random() * MAX_MOSAIC_GRAY);
        context.fillStyle = "rgb(" + gray + "," + gray + "," + gray + ")";
        context.fillRect(column * block, row * block, block + 1, block + 1);
      }
    }
  }

  // A padlock in the alert red with a dark outline, so the white of its body is clear on the static.
  function drawLock(canvas) {
    var s = canvas.width;
    var context = canvas.getContext("2d");
    var bodyX = s * 0.3, bodyY = s * 0.46, bodyW = s * 0.4, bodyH = s * 0.3;
    context.lineJoin = "round";
    context.lineWidth = s * 0.075;
    context.strokeStyle = ALERT_RED;
    context.beginPath();
    context.arc(s * 0.5, s * 0.44, s * 0.14, Math.PI, 0);
    context.lineTo(s * 0.64, bodyY + 2);
    context.moveTo(s * 0.36, s * 0.44);
    context.lineTo(s * 0.36, bodyY + 2);
    context.stroke();
    context.fillStyle = ALERT_RED;
    context.strokeStyle = "rgba(0,0,0,0.85)";
    context.lineWidth = s * 0.02;
    context.fillRect(bodyX, bodyY, bodyW, bodyH);
    context.strokeRect(bodyX, bodyY, bodyW, bodyH);
    context.fillStyle = "#f4f4f5";
    context.beginPath();
    context.arc(s * 0.5, s * 0.58, s * 0.035, 0, Math.PI * 2);
    context.fill();
    context.fillRect(s * 0.485, s * 0.58, s * 0.03, s * 0.1);
  }

  function photoBox(face, size) {
    var holder = el("div", "photo");
    holder.style.width = size + "px";
    holder.style.height = size + "px";
    if (face.kind === "known" && face.photoOf) {
      var url = photoUrl(face.photoOf);
      if (url && url !== "none") {
        var image = document.createElement("img");
        image.src = url;
        image.alt = "";
        holder.appendChild(image);
        return holder;
      }
    }
    var canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.max(16, Math.round(size));
    mosaics.push({ canvas: canvas, hasLock: face.kind === "restricted" });
    holder.appendChild(canvas);
    return holder;
  }

  function card(face, unit) {
    var node = el("div", "card");
    var cardWidth = (PHOTO_SIZE + GAP + TEXT_COLUMN) * unit;
    node.style.width = cardWidth + "px";
    node.appendChild(strip("ctOS_Profiler", HEADER_ROW, unit, "dark"));
    var body = el("div", "cardbody");
    body.style.marginTop = GAP * unit + "px";
    body.style.gap = GAP * unit + "px";
    body.appendChild(photoBox(face, PHOTO_SIZE * unit));
    var rows = el("div", "rows");
    if (face.kind === "known") {
      rows.appendChild(strip(face.name, NAME_ROW, unit, "white"));
      if (face.title) rows.appendChild(strip(face.title, NAME_ROW, unit, "white"));
      rows.appendChild(strip("Role: " + face.role, FACT_ROW, unit, "dark"));
      (face.departments || []).forEach(function (department) { rows.appendChild(strip(department, FACT_ROW, unit, "dark")); });
      (face.clearances || []).forEach(function (clearance) {
        var row = strip(clearance.code + " " + clearance.name + (clearance.site ? " · " + clearance.site : ""), FACT_ROW, unit, "dark");
        row.style.borderLeft = FACT_ROW * unit * 0.3 + "px solid " + (clearance.color || "#888");
        row.style.color = clearance.color || "#f4f4f5";
        rows.appendChild(row);
      });
    } else if (face.kind === "restricted") {
      rows.appendChild(strip(face.name, NAME_ROW, unit, "red"));
      rows.appendChild(strip(face.title, NAME_ROW, unit, "red"));
    } else {
      var small = strip(face.name, FACT_ROW, unit, "white");
      small.style.fontSize = FACT_ROW * unit * 0.55 + "px";
      rows.appendChild(small);
      rows.appendChild(strip(face.title, FACT_ROW, unit, "white"));
    }
    body.appendChild(rows);
    node.appendChild(body);
    return node;
  }

  // Where the picture really is inside the area: it keeps its shape, so there are bars on two sides.
  function pictureArea() {
    var width = picture.naturalWidth, height = picture.naturalHeight;
    var areaWidth = app.clientWidth, areaHeight = app.clientHeight;
    if (!width || !height) return null;
    var scale = Math.min(areaWidth / width, areaHeight / height);
    return { left: (areaWidth - width * scale) / 2, top: (areaHeight - height * scale) / 2, width: width * scale, height: height * scale };
  }

  var drawnFaces = "";

  function renderFaces(camera) {
    var area = camera && camera.faces && camera.faces.length ? pictureArea() : null;
    // Pictures come at 30 a second and the faces about 2, so the cards are only built again when something changed.
    // The photos are part of it: a card drawn before its photo arrived is drawn again once it has.
    var signature = area ? JSON.stringify([camera.faces, area, camera.faces.map(function (face) { return photos[face.photoOf]; })]) : "";
    if (signature === drawnFaces) return;
    drawnFaces = signature;
    faceLayer.textContent = "";
    mosaics = [];
    if (!area) return;
    camera.faces.forEach(function (face) {
      var left = area.left + face.box[0] * area.width, top = area.top + face.box[1] * area.height;
      var right = area.left + face.box[2] * area.width, bottom = area.top + face.box[3] * area.height;
      var box = el("div", "facebox");
      box.style.cssText = "left:" + left + "px;top:" + top + "px;width:" + (right - left) + "px;height:" + (bottom - top) + "px;border-color:" + (face.kind === "unregistered" ? UNKNOWN_COLOR : KNOWN_COLOR);
      faceLayer.appendChild(box);
      // About as tall as the face, within what stays readable. Same numbers as the robot and the console.
      var scale = Math.max(0.38, Math.min(0.6, (face.box[3] - face.box[1]) / 0.25));
      var node = card(face, area.height * scale);
      faceLayer.appendChild(node);
      // Right of the face, or left of it when there is no room, and kept inside the picture.
      var cardWidth = node.offsetWidth, cardHeight = node.offsetHeight;
      var x = right + 6 + cardWidth <= area.left + area.width ? right + 6 : left - 6 - cardWidth;
      x = Math.max(area.left, Math.min(x, area.left + area.width - cardWidth));
      var y = Math.max(area.top, Math.min(top, area.top + area.height - cardHeight));
      node.style.left = x + "px";
      node.style.top = y + "px";
    });
    paintMosaics();
  }

  function paintMosaics() {
    mosaics.forEach(function (mosaic) { drawMosaic(mosaic.canvas); if (mosaic.hasLock) drawLock(mosaic.canvas); });
  }
  setInterval(paintMosaics, MOSAIC_STEP_MS);

  // How long each thing stays on screen after the AI did it, in milliseconds.
  var ACTIVITY_MS = 8000;
  var WARNING_MS = 6000;
  var SCAN_MS = 15000;
  var DOORS_MS = 25000;
  var ZOOM_FRAME_MS = 3000;

  var menuPanel = el("div", "panel menu");
  var sidePanels = el("div", "side");
  var scanPanel = el("div", "panel scan");
  var doorPanel = el("div", "panel doors");
  sidePanels.appendChild(scanPanel);
  sidePanels.appendChild(doorPanel);
  var warningBar = el("div", "warning");
  var zoomFrame = el("div", "zoomframe");
  [menuPanel, sidePanels, warningBar, zoomFrame].forEach(function (node) { app.appendChild(node); });
  var drawnUi = "";

  function isRecent(thing, ms) {
    return Boolean(thing) && Date.now() - Date.parse(thing.at) < ms;
  }

  function drawMenu(menu) {
    menuPanel.appendChild(el("h2", "", menu.title));
    var list = el("ol");
    menu.items.forEach(function (item, index) {
      var row = el("li", index === menu.chosen ? "chosen" : "");
      row.appendChild(el("b", "", (index < 9 ? "0" : "") + (index + 1)));
      row.appendChild(el("span", "name", item.label));
      if (item.tag) row.appendChild(el("span", "tag" + (item.isAlert ? " alert" : ""), item.tag));
      list.appendChild(row);
    });
    if (!menu.items.length) list.appendChild(el("li", "", "Nothing here"));
    menuPanel.appendChild(list);
  }

  function drawDoors(doors) {
    doorPanel.appendChild(el("h2", "", "Door sys."));
    doors.forEach(function (door) {
      var label = !door.hasAccess ? "No access" : door.state === "open" ? "Open" : "Locked";
      var row = el("div", "door " + (!door.hasAccess ? "denied" : door.state));
      row.appendChild(el("span", "name", door.name));
      row.appendChild(el("span", "state", label));
      doorPanel.appendChild(row);
    });
  }

  // The minimap of the building: one level drawn from the map, the robots and the way one takes. A tap on the MAP tile switches it.
  var SVG = "http://www.w3.org/2000/svg";
  var mapPanel = el("div", "panel minimap");
  mapPanel.style.display = "none";
  app.appendChild(mapPanel);
  var drawnMap = "";
  var KIND_FILL = { toilets: "#2c6a8a", lift: "#7a5cff", stairs: "#4a4a6a", technical: "#5a3a3a", entrance: "#2f7d52", outdoor: "#22303a" };

  function svg(tag, attributes, text) {
    var node = document.createElementNS(SVG, tag);
    Object.keys(attributes || {}).forEach(function (name) { node.setAttribute(name, attributes[name]); });
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function switchMap(levelId) {
    fetch("/api/ai/" + aiId + "/view/minimap", { method: "POST", headers: { "X-View-Token": token, "content-type": "application/json" }, body: JSON.stringify(levelId ? { levelId: levelId } : {}) });
  }

  function drawMap(map) {
    mapPanel.textContent = "";
    var tabs = el("div", "maptabs");
    map.levels.forEach(function (level) {
      var tab = el("span", "maptab" + (level.id === map.levelId ? " on" : ""), level.id);
      tab.title = level.name;
      tab.onclick = function () { switchMap(level.id); };
      tabs.appendChild(tab);
    });
    mapPanel.appendChild(el("h2", "", "Map"));
    mapPanel.appendChild(tabs);
    var h = map.bounds.maxY;
    var picture = svg("svg", { viewBox: "0 0 " + map.bounds.maxX + " " + h, class: "mapsvg" });
    var flip = function (point) { return point[0] + "," + (h - point[1]); };
    map.places.forEach(function (place) {
      picture.appendChild(svg("polygon", { points: place.polygon.map(flip).join(" "), fill: KIND_FILL[place.kind] || "#17506b", "fill-opacity": "0.55", stroke: "#5fd8ff", "stroke-width": "0.12" }));
    });
    map.places.forEach(function (place) {
      var xs = place.polygon.map(function (point) { return point[0]; });
      var ys = place.polygon.map(function (point) { return point[1]; });
      var cx = (Math.min.apply(null, xs) + Math.max.apply(null, xs)) / 2;
      var cy = (Math.min.apply(null, ys) + Math.max.apply(null, ys)) / 2;
      var wide = Math.max.apply(null, xs) - Math.min.apply(null, xs);
      if (wide > 5) picture.appendChild(svg("text", { x: cx, y: h - cy, "text-anchor": "middle", "font-size": "1.15", fill: "#e8fbff" }, place.name.length > 18 ? place.name.slice(0, 17) + "…" : place.name));
    });
    map.doors.forEach(function (door) {
      var colour = door.kind === "open" ? "#5be37a" : door.kind === "manual" ? "#ffffff" : door.autonomous ? "#f2e65c" : "#ff9a3c";
      picture.appendChild(svg("rect", { x: door.x - 0.35, y: h - door.y - 0.35, width: 0.7, height: 0.7, fill: colour }));
    });
    if (map.route) {
      picture.appendChild(svg("polyline", { points: map.route.points.map(flip).join(" "), fill: "none", stroke: "#f2e65c", "stroke-width": "0.35", "stroke-dasharray": "0.8 0.5" }));
    }
    map.robots.forEach(function (robot) {
      var group = svg("g", { transform: "translate(" + robot.x + "," + (h - robot.y) + ") rotate(" + (-robot.headingDeg) + ")" });
      group.appendChild(svg("circle", { r: String(1.6 + (1 - robot.confidence) * 3), fill: "#ff3b5c", "fill-opacity": "0.18" }));
      group.appendChild(svg("polygon", { points: "1.5,0 -1,0.9 -1,-0.9", fill: "#ff3b5c", stroke: "#fff", "stroke-width": "0.15" }));
      picture.appendChild(group);
    });
    mapPanel.appendChild(picture);
    var caption = map.robots.length ? map.robots.map(function (robot) { return robot.name + " " + Math.round(robot.confidence * 100) + "%"; }).join(", ") : "No robot knows where it is";
    if (map.route) caption += " > " + map.route.toName;
    mapPanel.appendChild(el("div", "mapcaption", caption));
  }

  function renderMap() {
    var signature = JSON.stringify(state.map);
    if (signature === drawnMap) return;
    drawnMap = signature;
    mapPanel.style.display = state.map ? "block" : "none";
    if (state.map) drawMap(state.map);
  }

  // The panels are only built again when what they show changed, not 30 times a second.
  function renderUi() {
    var ui = state.ui;
    var menu = ui.menu;
    var doors = ui.doors && ui.doors.length && (isRecent(ui.doors[0], DOORS_MS) || (menu && menu.name.indexOf("door") === 0)) ? ui.doors : null;
    var scan = isRecent(ui.scan, SCAN_MS) ? ui.scan : null;
    var warning = isRecent(ui.warning, WARNING_MS) ? ui.warning : null;
    var zoom = isRecent(ui.zoom, ZOOM_FRAME_MS) && ui.zoom.level > 1 ? ui.zoom : null;
    var activity = isRecent(ui.activity, ACTIVITY_MS) ? ui.activity : null;
    var used = ui.used || {};
    Object.keys(tileOf).forEach(function (kind) {
      tileOf[kind].style.display = kind === "map" || (used[kind] && Date.now() - Date.parse(used[kind]) < ACTIVITY_MS) ? "grid" : "none";
      tileOf[kind].classList.toggle("on", kind === "map" ? Boolean(state.map) : Boolean(activity) && activity.kind === kind);
    });
    if (activity) statusBig.textContent = activity.title;
    statusDetail.textContent = activity ? activity.detail : "";

    var signature = JSON.stringify([menu, doors, scan, warning, zoom]);
    if (signature === drawnUi) return;
    drawnUi = signature;
    [menuPanel, scanPanel, doorPanel, warningBar, zoomFrame].forEach(function (node) { node.textContent = ""; });
    menuPanel.style.display = menu ? "block" : "none";
    scanPanel.style.display = scan ? "block" : "none";
    doorPanel.style.display = doors ? "block" : "none";
    warningBar.style.display = warning ? "flex" : "none";
    zoomFrame.style.display = zoom ? "grid" : "none";
    if (menu) drawMenu(menu);
    if (doors) drawDoors(doors);
    if (scan) {
      scanPanel.appendChild(el("h2", "", "Environment"));
      scan.rows.forEach(function (row) {
        var line = el("div", "reading");
        line.appendChild(el("span", "", row.label));
        line.appendChild(el("b", "", row.value));
        scanPanel.appendChild(line);
      });
    }
    if (warning) {
      warningBar.appendChild(el("div", "mark", "!"));
      var words = el("div");
      words.appendChild(el("strong", "", warning.title));
      words.appendChild(el("span", "", warning.text));
      warningBar.appendChild(words);
    }
    if (zoom) zoomFrame.appendChild(el("span", "", "x" + zoom.level));
  }

  // What the AI hears: the loudness of the sound as two traces, and the words under them. Shown only while it listens.
  var voicePanel = el("div", "panel voice");
  var voiceTitle = el("h2", "", "Analyzing voice");
  var voiceSource = el("div", "sub");
  var voiceLines = el("ol");
  var voiceTrace = document.createElement("canvas");
  voiceTrace.width = 480;
  voiceTrace.height = 96;
  [voiceTitle, voiceSource, voiceLines, voiceTrace].forEach(function (node) { voicePanel.appendChild(node); });
  voicePanel.style.display = "none";
  app.appendChild(voicePanel);
  var drawnLines = "";
  // Loudness of ordinary speech, drawn at the full height of a trace.
  var FULL_TRACE_LEVEL = 0.15;
  var TRACE_POINTS = 64;

  function drawTrace(levels, middle, color, flip) {
    var context = voiceTrace.getContext("2d");
    var step = voiceTrace.width / (TRACE_POINTS - 1);
    context.strokeStyle = color;
    context.lineWidth = 2;
    context.beginPath();
    for (var index = 0; index < TRACE_POINTS; index++) {
      var level = levels[levels.length - TRACE_POINTS + index] || 0;
      var height = Math.min(1, level / FULL_TRACE_LEVEL) * 22 * (index % 2 ? 1 : -1) * flip;
      if (index === 0) context.moveTo(0, middle + height);
      else context.lineTo(index * step, middle + height);
    }
    context.stroke();
  }

  function renderVoice(voice) {
    voicePanel.style.display = voice ? "block" : "none";
    if (!voice) return;
    voiceSource.textContent = voice.device;
    var signature = JSON.stringify(voice.lines);
    if (signature !== drawnLines) {
      drawnLines = signature;
      voiceLines.textContent = "";
      voice.lines.forEach(function (line) { voiceLines.appendChild(el("li", "", line)); });
    }
    voiceTrace.getContext("2d").clearRect(0, 0, voiceTrace.width, voiceTrace.height);
    drawTrace(voice.levels, 24, "#f2e65c", 1);
    drawTrace(voice.levels, 72, "#5fd8ff", -1);
  }

  // The view follows the camera the AI chose, until the person watching picks another one.
  function followFocus() {
    // A camera that was just turned on has no picture for some seconds, an RTSP one especially. Following it
    // before then would fall back to the first camera and never come back to it.
    var hasPicture = state.cameras.some(function (camera) { return camera.deviceId === state.ui.focus; });
    if (hasPicture && state.ui.focus !== state.followed) {
      state.followed = state.ui.focus;
      state.selected = state.ui.focus;
    }
  }

  function renderTabs() {
    tabs.textContent = "";
    if (state.cameras.length < 2) return;
    state.cameras.forEach(function (camera) {
      var button = el("button", "", camera.name);
      button.setAttribute("aria-pressed", String(camera.deviceId === state.selected));
      button.onclick = function () { state.selected = camera.deviceId; render(); };
      tabs.appendChild(button);
    });
  }

  function render() {
    var camera = state.cameras.filter(function (c) { return c.deviceId === state.selected; })[0] || state.cameras[0];
    noSignal.style.display = camera ? "none" : "grid";
    picture.style.display = camera ? "block" : "none";
    if (camera) {
      state.selected = camera.deviceId;
      picture.src = "data:image/jpeg;base64," + camera.jpeg;
      state.lastFrameAt = Date.parse(camera.capturedAt);
    }
    renderFaces(camera);
    var index = camera ? state.cameras.indexOf(camera) + 1 : 0;
    cameraTitle.textContent = "";
    cameraTitle.appendChild(document.createTextNode("CAMERA " + (index < 10 ? "0" : "") + index));
    cameraTitle.appendChild(el("small", "", camera ? " " + camera.name.toUpperCase() : ""));
    cameraSub.textContent = camera ? "ctOS · " + camera.deviceId + "\nSection AI-" + aiId.slice(0, 6) : "Section AI-" + aiId.slice(0, 6);
    cameraSub.style.whiteSpace = "pre-line";
    var age = camera ? Date.now() - state.lastFrameAt : 0;
    var isLive = camera && age < STALE_MS;
    statusBig.textContent = isLive ? "Scanning" : camera ? "Signal lost" : "Standing by";
    statusIcon.textContent = isLive ? "◎" : "!";
    readoutBig.textContent = isLive ? (age / 1000).toFixed(1) + " s" : "--";
    readoutSmall.textContent = "Picture age · " + state.cameras.length + " camera" + (state.cameras.length === 1 ? "" : "s");
    renderTabs();
    renderUi();
  }

  function renderLog() {
    if (!logList) return;
    logList.textContent = "";
    state.log.slice(-LOG_LINES).forEach(function (entry) {
      var prefix = entry.kind === "in" ? "> " : entry.kind === "api" ? "~ " : "  ";
      logList.appendChild(el("li", entry.kind, prefix + entry.text));
    });
  }

  // The next request waits for the answer to the last one, so a slow link lowers the rate instead of piling up requests.
  function pollFrames() {
    get("/view/frames")
      .then(function (answer) { state.cameras = answer.cameras; state.ui = answer.ui || {}; state.map = answer.map || null; renderMap(); followFocus(); renderVoice(answer.voice); })
      .catch(function () { state.cameras = []; renderVoice(null); })
      .then(function () { render(); setTimeout(pollFrames, FRAME_MS); });
  }

  function pollLog() {
    get("/view/log?after=" + state.lastSeq).then(function (answer) {
      answer.entries.forEach(function (entry) { state.log.push(entry); state.lastSeq = entry.seq; });
      state.log = state.log.slice(-200);
      renderLog();
    }).catch(function () { /* the next round tries again */ });
  }

  render();
  pollFrames();
  if (logList) { pollLog(); setInterval(pollLog, LOG_MS); }
})();
