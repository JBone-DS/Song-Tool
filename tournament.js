// Tournament page: a directory of tournaments, player profiles, joining and approving, army lists, rounds, results and standings.
// The pairing and scoring maths is in tournament-core.js; list checking reuses the rules in app.js.
//
// Everything is stored in a Supabase database (cloud.js, schema.sql). People sign in with an email link and have one profile each.
//  - Anyone can browse the directory and open a tournament (read-only) without an account.
//  - A signed-in player asks to join; the organiser approves or declines. Players set their army list; the organiser locks lists,
//    which stops changes; an opponent sees both lists once they are matched, and everyone does when the tournament finishes.
//  - The organiser runs the rounds and can change anything; the two players in a game can report its victory points and
//    destroyed units while the round is open.
// The page works on one tournament at a time, `ui.t` (see cloud-core.js for its shape). The organiser's edits to it are saved
// with `commit`; a player's reports with `cloud.reportGame`.

let me = null;                      // my profile once I have made one
const people = new Map();           // profile id -> profile, for everyone seen on screen
const ui = {
  tab: "directory", tid: null, t: null, sub: "overview", msg: "", confirm: null, email: "", authMsg: "",
  dir: null, dirQ: "", dirOpen: false, dirCountry: "", dirFormat: "", dirFrom: new Date().toISOString().slice(0, 10), dirTo: "", calMonth: "", cal: null, mine: null, loading: false, profileForm: null, newTournament: false,
  openKills: null, drawWarnings: [], stopWatching: null, renderPending: false, pasteList: "",
};

const profile = id => people.get(id);
// the profile page shows me, or another player when ui.viewing is set (?player=<id>, from the Rankings search)
const subjectId = () => ui.viewing ?? myId();
const viewingMe = () => !ui.viewing || ui.viewing === myId();
const ofSubject = (mine, other) => (viewingMe() ? mine : other(nameOf(subjectId())));
const current = () => ui.t;
const nameOf = pid => displayName(profile(pid)) || "(unknown player)";        // the public name: the nickname
const matchOf = pid => matchName(profile(pid)) || "(unknown player)";          // nickname plus real name, for match-ups and game history
const clubOf = pid => (profile(pid)?.club ?? "").trim().toLowerCase();
const facName = id => data.factionsById.get(id)?.name.replace(/^House /, "") ?? "";
const today = () => new Date().toISOString().slice(0, 10);
const myId = () => cloud.user?.id ?? null;
const isOrganiser = t => !!t && !!myId() && t.owner === myId();
const myEntry = t => (myId() ? t.players.find(p => p.pid === myId()) ?? t.requests.find(p => p.pid === myId()) ?? null : null);
const active = t => t.players.filter(p => !p.dropped);
// ---- team events (see the team section of tournament-core.js)
const isTeam = t => t?.format === "team";
const teamOf = (t, pid) => (t.players.find(p => p.pid === pid) ?? t.requests.find(p => p.pid === pid))?.teamId ?? null;
const teamById = (t, id) => (t.teams ?? []).find(x => x.id === id);
const teamLabel = (t, id) => teamById(t, id)?.name ?? "(team)";
const myTeam = t => { const e = myEntry(t); return e?.teamId ? teamById(t, e.teamId) ?? null : null; };
// the people on a team: approved players still playing and people still waiting (not declined)
const teamMembers = (t, id) => [...t.players.filter(p => !p.dropped).map(p => ({ ...p, status: "approved", teamOk: true })), ...t.requests.filter(r => r.status !== "declined")].filter(p => p.teamId === id);
const teamNote = t => (isTeam(t) ? el("p", { className: "team-note", textContent: `This is a team event (teams of up to ${t.teamSize}). Players are to assign a team captain, and that player applies for entry for the squad as a whole.` }) : "");
// a tournament counts for ratings if it has at least this many players (the database decides for real; the site
// administrator can override it)
const MIN_RATED_PLAYERS = 16;
const PROVISIONAL = PROVISIONAL_GAMES;
const ratedNow = t => t.players.length >= MIN_RATED_PLAYERS;
// the plain message from a database error
const problem = err => (err?.message ?? String(err)).replace(/^.*?:\s*(?=[A-Z])/, "");

// the points of each row of a player's locked list, for scoring destroyed units
function rowPointsOf(t, pid, g) {
  const info = infoFor(t, pid, g);
  return (info?.rows ?? []).map(r => (r ? r.withAttachments : 0));
}
// what the engine needs to know about each player's list: points per row, which rows are units, and points that start on the table
function ctx(t) {
  const info = (pid, g) => infoFor(t, pid, g);   // the list that player played in that game
  return {
    rowPoints: (pid, g) => rowPointsOf(t, pid, g),
    unitRows: (pid, g) => (info(pid, g)?.rows ?? []).flatMap((r, i) => (r ? [i] : [])),
    tableStart: (pid, g) => { const i = info(pid, g); return i ? i.points - i.ncuPoints : 0; },   // army total less NCU costs
  };
}
const stand = t => standings(t, ctx(t));


function commit(msg = "", g) {
  ui.msg = msg;
  persist(g);
  render();
}
// number and result fields redraw after the click has settled, so tabbing between them keeps working
function commitLater(g) {
  persist(g);
  setTimeout(render, 0);
}
// save what was just changed: the organiser's edits to the tournament, or a player's report of their game
function persist(g) {
  const t = ui.t;
  if (!t) return;
  if (isOrganiser(t)) cloud.schedule(t); else if (g) cloud.reportGame(g);
}

// an action that needs a second click, like deleting
function sure(key, label, action, cls = "row-btn") {
  return el("button", { className: cls, textContent: ui.confirm === key ? "Click again to confirm" : label,
    onclick: () => { if (ui.confirm === key) { ui.confirm = null; action(); } else { ui.confirm = key; render(); } } });
}
const btn = (text, onclick, disabled = false) => el("button", { className: "row-btn", textContent: text, onclick, disabled });
const opt = (v, t, sel) => el("option", { value: v, textContent: t, selected: sel });
const field = (label, node) => el("label", {}, label + " ", node);
const textInput = (value, ph, onchange, w = 160) => el("input", { type: "text", value: value ?? "", placeholder: ph, className: "paste", style: `flex:0 1 ${w}px`, onchange: e => onchange(e.target.value) });

// ---- lists ----------------------------------------------------------------

const listCache = new Map();
// what the page shows about a list code: its faction, commander, points
function listInfo(code) {
  if (!code) return null;
  if (!listCache.has(code)) {
    const l = decodeList(code);
    // one entry per row of the list (null for an empty row): the unit, its points alone and with its attachments
    const rows = l ? l.entries.map((e, i) => {
      if (!e.unit) return null;
      const atts = attachmentCosts(e, l);
      return { unit: data.unitsById.get(e.unit), points: rowCost(l, i), withAttachments: rowCost(l, i) + atts.reduce((n, c) => n + c.cost, 0), attachments: atts.map(c => c.attachment.name) };
    }) : [];
    listCache.set(code, l ? { list: l, name: l.name, faction: facName(l.faction), commander: l.commander ? data.commandersById.get(l.commander)?.name : "", points: totalPoints(l), ncuPoints: l.ncus.reduce((n, id) => n + ncuCost(l, id), 0), rows } : null);
  }
  return listCache.get(code);
}
// faction, commander and points of a list code, stored with the tournament entry so records can be kept per faction
function listMeta(code) {
  const l = code ? decodeList(code) : null;
  return l ? { faction: l.faction, commander: l.commander || null, points: totalPoints(l) } : {};
}
function codeFromText(text) {
  const t = text.trim();
  return t.includes("#list=") ? t.slice(t.indexOf("#list=") + 6) : t;
}
// problems that stop a list being locked into this tournament
function lockProblems(t, code) {
  const info = listInfo(code);
  if (!info) return ["There is no valid list to lock."];
  const out = validateList(info.list);
  if (info.list.gameSize !== t.points) out.unshift(`The list is built for ${info.list.gameSize} points, the tournament is ${t.points}`);
  return out;
}
// ---- two lists per player ---------------------------------------------------
// Every player enters two lists of one faction (they may be the same list twice) and, for each game, secretly locks in one of them.
const entryCodes = p => [p?.listCode ?? null, p?.listCode2 ?? null];
const listCodeOf = (p, slot) => (slot === 2 ? p?.listCode2 : p?.listCode) ?? null;
// the list a player plays in a game: the one they locked in (their first list until they have)
function gameListCode(t, g, pid) {
  const p = t.players.find(x => x.pid === pid);
  return listCodeOf(p, (g.a === pid ? g.pickA : g.pickB) ?? 1);
}
const infoFor = (t, pid, g) => listInfo(g ? gameListCode(t, g, pid) : t.players.find(p => p.pid === pid)?.listCode);
const bothLocked = g => g.b === null || !!(g.lockedA && g.lockedB);
// what is wrong with a player's pair of lists (empty when fine)
function entryProblems(t, p) {
  const [c1, c2] = entryCodes(p), out = [];
  if (!c1) return ["no list"];
  if (!c2) out.push("no second list");
  for (const [n, c] of [[1, c1], [2, c2]]) if (c) out.push(...lockProblems(t, c).map(x => (c2 ? `List ${n}: ` : "") + x));
  const f1 = listInfo(c1)?.list.faction, f2 = c2 ? listInfo(c2)?.list.faction : f1;
  if (f1 && f2 && f1 !== f2) out.push("both lists must be of the same faction");
  return out;
}
// "View list" links: one when both lists are the same list, otherwise one for each
function listLinks(p) {
  const [c1, c2] = entryCodes(p), link = (code, label) => el("a", { className: "row-btn", href: `index.html#list=${code}`, target: "_blank", textContent: label });
  if (!c1) return [];
  return c2 ? [link(c1, "View list 1"), link(c2, "View list 2")] : [link(c1, "View list 1"), el("span", { className: "row-btn ghost", textContent: "View list 2", "aria-hidden": "true" })];   // the empty slot keeps the buttons in line
}
const listsSummary = p => {
  const [c1, c2] = entryCodes(p);
  if (!c1) return "No list yet";
  if (!c2) return `${listSummary(c1)} (second list missing)`;
  return c2 === c1 ? `${listSummary(c1)} (both lists)` : `1: ${listSummary(c1)}; 2: ${listSummary(c2)}`;
};
const commandersOf = p => [...new Set(entryCodes(p).map(c => listInfo(c)?.commander).filter(Boolean))].join(" / ");
const savedLists = () => storeGet(STORE_SAVED, []).map(s => { const l = sanitizeList(s.list); return { name: s.name, code: l ? encodeList(l) : "" }; }).filter(s => s.code);


// ---- my profile -----------------------------------------------------------

async function saveMyProfile() {
  const f = ui.profileForm;
  if (!f.firstName.trim() || !f.lastName.trim()) { ui.msg = "Please enter your first and last name."; return render(); }
  if (!f.nickname.trim().replace(/"/g, "")) { ui.msg = "Please choose a nickname. It is the name shown publicly next to your rankings."; return render(); }
  const clean = { id: myId(), firstName: f.firstName.trim(), lastName: f.lastName.trim(), nickname: f.nickname.trim().replace(/"/g, ""), club: f.club.trim(), country: f.country.trim(), avatarAt: me?.avatarAt ?? null };
  try {
    await cloud.saveProfile(clean);
    const first = !me;
    me = clean; people.set(clean.id, clean); ui.profileForm = null;
    ui.msg = first ? "Profile created. You can now join tournaments or run your own." : "Profile saved.";
    history.replaceState(null, "", first ? location.pathname : location.pathname + "?profile=me"); ui.editProfile = false;
    if (first) { ui.tab = "directory"; await enterTab(); return; }
    ui.tab = "profile"; await enterTab(); return;
  } catch (err) { ui.msg = `Could not save your profile: ${problem(err)}`; }
  render();
}
// a profile picture is cropped to a square and shrunk to 256 pixels before upload
async function shrinkImage(file, size) {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height), sx = (bmp.width - side) / 2, sy = (bmp.height - side) / 2;
  const cv = document.createElement("canvas"); cv.width = cv.height = size;
  cv.getContext("2d").drawImage(bmp, sx, sy, side, side, 0, 0, size, size);
  return new Promise((res, rej) => cv.toBlob(b => (b ? res(b) : rej(new Error("That image could not be read."))), "image/jpeg", 0.85));
}
async function pickAvatar(file) {
  if (!file) return;
  if (!file.type.startsWith("image/")) { ui.msg = "Choose an image file (JPEG, PNG or WebP)."; return render(); }
  try {
    const at = await cloud.setAvatar(await shrinkImage(file, 256));
    me = { ...me, avatarAt: at }; people.set(me.id, me); ui.msg = "Picture updated.";
  } catch (err) { ui.msg = `Could not upload the picture: ${problem(err)}`; }
  render();
}
async function dropAvatar() {
  try { await cloud.removeAvatar(); me = { ...me, avatarAt: null }; people.set(me.id, me); ui.msg = "Picture removed."; }
  catch (err) { ui.msg = `Could not remove the picture: ${problem(err)}`; }
  render();
}
// a round picture of a player, or their initials until (or unless) a picture loads
function avatar(p, size = 28) {
  const box = el("span", { className: "avatar", style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px`, textContent: initialsOf(p) });
  const url = cloud.avatarUrl(p);
  if (url) { const img = new Image(); img.alt = ""; img.onload = () => box.replaceChildren(img); img.src = url; }
  return box;
}
// a player in a table; real names are added only where the organiser manages players
const personCell = (pid, withReal = false) => el("td", {}, avatar(profile(pid)), withReal ? matchOf(pid) : nameOf(pid));

// the profile is shown read-only; "Edit profile" opens a separate page (address ?profile=edit) with the form
function setEditProfile(on) {
  ui.editProfile = on; ui.profileForm = null; ui.msg = "";
  history.pushState(null, "", location.pathname + (on ? "?profile=edit" : "?profile=me"));
  render();
}
const playerParam = () => new URLSearchParams(location.search).get("player");   // another player's page (from the Rankings search)
const profileParam = () => new URLSearchParams(location.search).get("profile");   // "me" (view) or "edit"

// nickname in bold with the real name beneath (or the real name in bold when there is no nickname)
function profileNames(p) {
  const real = `${p.firstName} ${p.lastName}`.trim();
  return p.nickname ? [el("h2", { textContent: p.nickname }), el("p", { className: "real-name", textContent: real })] : [el("h2", { textContent: real })];
}
function renderProfileEdit() {
  const f = ui.profileForm ?? { firstName: "", lastName: "", nickname: "", club: "", country: "", ...(me ?? {}) };
  ui.profileForm = f;
  return [el("section", { className: "an-panel" }, el("h2", { textContent: me ? "Edit profile" : "Create your profile" }),
    el("p", { className: "meta", textContent: "Your nickname is your public name: it is what everyone sees next to your rating, rankings and results. Your real name is shown only in tournament match-ups, to opponents and organisers, in your game history and on your own profile. Your email address will never be publicly displayed." }),
    me ? el("div", { className: "avatar-row" }, avatar(me, 72),
      el("label", { className: "row-btn" }, me.avatarAt ? "Change picture " : "Add a picture ", el("input", { type: "file", accept: "image/*", style: "display:none", onchange: e => pickAvatar(e.target.files[0]) })),
      me.avatarAt ? btn("Remove picture", dropAvatar) : "") : "",
    el("div", { className: "an-pick" },
      textInput(f.firstName, "First name (required)", v => { f.firstName = v; }, 170), textInput(f.lastName, "Last name (required)", v => { f.lastName = v; }, 170), textInput(f.nickname, "Nickname (required)", v => { f.nickname = v; }, 170)),
    el("div", { className: "an-pick" },
      textInput(f.club, "Club (optional)", v => { f.club = v; }, 190), field("Country (optional)", el("select", { id: "profile-country", onchange: e => { f.country = e.target.value; } },
        opt("", "- not set -", !f.country), ...(f.country && !COUNTRIES.some(([n]) => n === f.country) ? [opt(f.country, `${f.country} (please choose again)`, true)] : []),
        ...COUNTRIES.map(([n]) => opt(n, n, f.country === n))))),
    el("div", { className: "an-pick" }, btn(me ? "Save profile" : "Create profile", saveMyProfile), me ? btn("Back to my profile", () => setEditProfile(false)) : ""),
    el("p", { className: "meta", textContent: "Publicly you will appear as " + (f.nickname.trim().replace(/"/g, "") || "your nickname") + (f.firstName.trim() ? `. In match-ups: ${f.nickname.trim().replace(/"/g, "") || "nickname"} (${[f.firstName.trim(), f.lastName.trim()].filter(Boolean).join(" ")})` : "") }))];
}

function renderProfile() {
  if (!ui.viewing && (!me || ui.editProfile)) return renderProfileEdit();
  const who = ui.viewing ? profile(ui.viewing) : me;
  if (!who) return el("p", { className: "meta", textContent: ui.loading ? "Loading..." : "That player was not found." });
  const st = ui.stats, stat = (n, label) => el("div", { className: "stat" }, el("b", { textContent: n }), el("span", { textContent: label }));
  return [el("section", { className: "an-panel profile-head" }, avatar(who, 72),
      el("div", {}, ...profileNames(who), el("p", { className: "meta", textContent: [who.club, who.country].filter(Boolean).join(" - ") || "No club or country set" })),
      viewingMe() ? btn("Edit profile", () => setEditProfile(true)) : ""),
    el("section", { className: "an-panel" }, el("h2", { textContent: ofSubject("My record", n => `${n}'s record`) }),
      st ? el("div", { className: "stat-grid" }, stat(st.games_played, "Games played"), stat(`${st.game_wins}-${st.game_draws}-${st.game_losses}`, "Won-drawn-lost"), stat(st.tournaments_played, "Tournaments played"),
        stat(st.tournament_wins, "Tournament wins"), stat(st.podium_finishes, "Podium finishes"))
        : el("p", { className: "meta", textContent: ofSubject("Your record appears once you have played.", () => "Their record appears once they have played.") }),
      el("p", { className: "meta", textContent: "Counted from finished rounds and finished tournaments." })),
    viewingMe() ? renderCalendar() : "",
    ...renderRatings()];
}

// ---- my tournament calendar (my profile): tournaments I run or have joined, by month ---------------------------------

function renderCalendar() {
  const m = ui.cal;
  if (!m) return "";
  const mine = [...m.owned.map(s => ({ ...s, role: "Organiser" })), ...m.joined.filter(s => s.myStatus !== "declined").map(s => ({ ...s, role: s.myStatus === "approved" ? "Playing" : "Requested" }))].filter(s => s.date);
  const now = today();
  ui.calMonth ||= now.slice(0, 7);
  const [y, mo] = ui.calMonth.split("-").map(Number), first = new Date(Date.UTC(y, mo - 1, 1)), days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7;   // Monday first
  const shift = n => { const d = new Date(Date.UTC(y, mo - 1 + n, 1)); ui.calMonth = d.toISOString().slice(0, 7); render(); };
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(el("div", { className: "cal-day blank" }));
  for (let d = 1; d <= days; d++) {
    const iso = `${ui.calMonth}-${String(d).padStart(2, "0")}`;
    cells.push(el("div", { className: "cal-day" + (iso === now ? " today" : "") }, el("span", { className: "cal-n", textContent: d }),
      ...mine.filter(s => s.date === iso).map(s => el("button", { type: "button", className: "cal-ev " + s.role.toLowerCase(), title: `${s.name} - ${s.role}${s.location ? ` - ${s.location}` : ""}`, textContent: s.name, onclick: () => openTournament(s.id) }))));
  }
  const upcoming = mine.filter(s => s.date >= now && s.status !== "finished").sort((a, b) => a.date.localeCompare(b.date));
  return el("section", { className: "an-panel" }, el("h2", { textContent: "My tournament calendar" }),
    el("div", { className: "an-pick" }, btn("<", () => shift(-1)), el("b", { textContent: first.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) }), btn(">", () => shift(1)),
      btn("Today", () => { ui.calMonth = now.slice(0, 7); render(); }),
      el("span", { className: "meta" }, el("span", { className: "cal-key organiser" }), " Organising ", el("span", { className: "cal-key playing" }), " Playing ", el("span", { className: "cal-key requested" }), " Waiting for approval")),
    el("div", { className: "cal-grid" }, ...["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(n => el("div", { className: "cal-head", textContent: n })), ...cells),
    el("h3", { textContent: "Coming up" }),
    upcoming.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
      el("thead", {}, el("tr", {}, ...["Date", "Tournament", "Location", "My place", ""].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...upcoming.map(s => el("tr", {}, el("td", { textContent: s.date }), el("td", { textContent: s.name }), el("td", { textContent: s.location || "-" }),
        el("td", { textContent: s.role === "Requested" ? "Waiting for approval" : s.role }), el("td", { className: "tn-actions" }, btn("Open", () => openTournament(s.id))))))))
      : el("p", { className: "meta", textContent: "Nothing coming up. Find a tournament in the directory and it will appear here once you ask to join." }));
}

// ---- rating, faction records and game history (my profile) -------------------------------------

const pct = (w, n) => (n ? `${Math.round((100 * w) / n)}%` : "-");
const wdl = r => `${r.wins}-${r.draws}-${r.losses}`;
function renderRatings() {
  const R = ui.rating, games = ui.games;
  if (!R || !games) return [el("section", { className: "an-panel" }, el("h2", { textContent: "Rating" }), el("p", { className: "meta", textContent: "Loading..." }))];
  const overall = R.rows.find(r => r.scope === "overall"), rank = R.ranks.find(r => r.scope === "overall");
  const rated = games.filter(g => g.rated);
  const big = el("div", { className: "stat-grid" },
    el("div", { className: "stat" }, el("b", { textContent: overall ? Math.round(overall.rating) : "1500" }), el("span", { textContent: overall ? `Rating (\u00b1${Math.round(overall.rd)})` : "Rating (unrated)" })),
    el("div", { className: "stat" }, el("b", { textContent: rank ? `#${rank.position}` : "-" }), el("span", { textContent: rank ? `of ${rank.ranked_players} ranked players` : `Ranked after ${PROVISIONAL.overall} rated games` })),
    el("div", { className: "stat" }, el("b", { textContent: rated.length }), el("span", { textContent: "Rated games" })),
    el("div", { className: "stat" }, el("b", { textContent: rated.length ? wdl(factionRecords(rated.map(g => ({ ...g, faction: "x" }))).mine.get("x")) : "-" }), el("span", { textContent: "Rated won-drawn-lost" })));
  const panel = el("section", { className: "an-panel" }, el("h2", { textContent: "Rating" }), big,
    overall && isProvisional(overall.games) ? el("p", { className: "meta", textContent: `Provisional: fewer than ${PROVISIONAL.overall} rated games, so the rating can still move a lot.` }) : "",
    renderRatingChart(R.history),
    el("p", { className: "meta", textContent: `Glicko-2 rating (start 1500). Only finished tournaments with ${MIN_RATED_PLAYERS} or more players count. The \u00b1 figure is how uncertain the rating is.` }));
  return [panel, renderFactionPanel(R, games), renderHistory(games)];
}
// the rating after each rated tournament, as a line chart: overall or any one faction; hover a point for the tournament
const escapeHtml = x => String(x ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function ratingChartSvg(points, w = 640, h = 240) {
  const L = 46, R = 14, T = 12, B = 30;   // room for the axes
  const all = [{ rating: 1500, label: "Starting rating" }, ...points];
  const v = all.map(p => p.rating), step = Math.max(10, Math.ceil((Math.max(...v, 1500) - Math.min(...v, 1500) + 30) / 4 / 10) * 10);
  const lo = Math.floor((Math.min(...v, 1500) - 10) / step) * step, hi = lo + step * Math.ceil((Math.max(...v, 1500) + 10 - lo) / step), span = hi - lo;
  const x = i => L + (all.length === 1 ? 0 : (i / (all.length - 1)) * (w - L - R)), y = r => T + (1 - (r - lo) / span) * (h - T - B);
  const ticks = Array.from({ length: Math.round(span / step) + 1 }, (_, k) => lo + k * step);
  const grid = ticks.map(t => `<line x1="${L}" x2="${w - R}" y1="${y(t)}" y2="${y(t)}" stroke="currentColor" opacity=".15"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="currentColor" opacity=".7">${t}</text>`).join("");
  const base = `<line x1="${L}" x2="${w - R}" y1="${y(1500)}" y2="${y(1500)}" stroke="currentColor" opacity=".4" stroke-dasharray="4 4"/>`;
  const line = `<polyline fill="none" stroke="var(--accent, #E6C34A)" stroke-width="2.5" stroke-linejoin="round" points="${all.map((p, i) => `${x(i)},${y(p.rating)}`).join(" ")}"/>`;
  const dots = all.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.rating)}" r="${i ? 4 : 3}" fill="var(--accent, #E6C34A)" stroke="var(--bg, #1C2127)" stroke-width="1.5"><title>${escapeHtml(p.label)}: ${Math.round(p.rating)}${p.rd ? ` (\u00b1${Math.round(p.rd)})` : ""}</title></circle>`).join("");
  const first = points[0], last = points.at(-1);
  const xl = `<text x="${L}" y="${h - 8}" font-size="11" fill="currentColor" opacity=".7">Start</text><text x="${w - R}" y="${h - 8}" text-anchor="end" font-size="11" fill="currentColor" opacity=".7">${escapeHtml(last?.date || last?.name || "")}</text>`;
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Rating after each rated tournament">${grid}${base}${line}${dots}${xl}</svg>`;
}
function renderRatingChart(hist) {
  if (!hist?.length) return el("p", { className: "meta", textContent: ofSubject("Your rating graph appears after your first rated tournament.", () => "The rating graph appears after a first rated tournament.") });
  const scopes = ["overall", ...[...new Set(hist.map(h => h.scope))].filter(s => s !== "overall").sort((a, b) => (facName(a) || a).localeCompare(facName(b) || b))];
  if (!scopes.includes(ui.chartScope)) ui.chartScope = "overall";
  const pts = hist.filter(h => h.scope === ui.chartScope).map(h => ({ rating: h.rating, rd: h.rd, date: h.date, label: `${h.name || "Tournament"}${h.date ? ` (${h.date})` : ""}` }));
  const box = el("div", { className: "rating-chart" });
  box.innerHTML = pts.length ? ratingChartSvg(pts) : "";
  const first = pts[0], last = pts.at(-1), change = pts.length ? Math.round(last.rating - 1500) : 0;
  return el("div", {},
    scopes.length > 1 ? el("div", { className: "an-pick" }, el("span", { className: "meta", textContent: "Graph:" }),
      ...scopes.map(sc => btn(sc === "overall" ? "Overall" : facName(sc) || sc, () => { ui.chartScope = sc; render(); }, sc === ui.chartScope))) : "",
    box,
    pts.length ? el("p", { className: "meta", textContent: `${pts.length} rated tournament${pts.length === 1 ? "" : "s"}. ${ui.chartScope === "overall" ? "Overall" : facName(ui.chartScope) || ui.chartScope} rating now ${Math.round(last.rating)} (${change >= 0 ? "+" : ""}${change} since the start).` }) : "");
}
function renderFactionPanel(R, games) {
  const { mine, versus } = factionRecords(games), byRating = ui.facView === "rating";
  const toggle = el("div", { className: "an-pick" }, btn("Record", () => { ui.facView = "record"; render(); }, !byRating), btn("Faction rating", () => { ui.facView = "rating"; render(); }, byRating));
  const name = id => facName(id) || id;
  let table;
  if (!byRating) {
    const rows = [...mine].sort((a, b) => b[1].games - a[1].games);
    table = rows.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table" },
      el("thead", {}, el("tr", {}, ...["Faction", "Games", "Won-drawn-lost", "Win %"].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...rows.map(([f, r]) => el("tr", {}, el("td", { textContent: name(f) }), el("td", { textContent: r.games }), el("td", { textContent: wdl(r) }), el("td", { textContent: pct(r.wins, r.games) }))))))
      : el("p", { className: "meta", textContent: ofSubject("Faction records appear once your games are in tournaments whose lists are public.", () => "Faction records appear once games are in tournaments whose lists are public.") });
  } else {
    const rows = R.rows.filter(r => r.scope !== "overall").sort((a, b) => b.rating - a.rating), rk = f => R.ranks.find(r => r.scope === f);
    table = rows.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table" },
      el("thead", {}, el("tr", {}, ...["Faction", "Rating", "Rated games", "Faction rank"].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...rows.map(r => el("tr", {}, el("td", { textContent: name(r.scope) }), el("td", { textContent: `${Math.round(r.rating)} \u00b1${Math.round(r.rd)}${isProvisional(r.games, r.scope) ? " (provisional)" : ""}` }),
        el("td", { textContent: r.games }), el("td", { textContent: rk(r.scope) ? `#${rk(r.scope).position} of ${rk(r.scope).ranked_players}` : "-" }))))))
      : el("p", { className: "meta", textContent: "Faction ratings appear after rated games with a faction." });
  }
  const vs = [...versus].sort((a, b) => b[1].games - a[1].games);
  return el("section", { className: "an-panel" }, el("h2", { textContent: "By faction" }), toggle, table,
    byRating ? el("p", { className: "meta", textContent: `A faction rating is earned only with that faction's games, against opponents' overall ratings. Ranked after ${PROVISIONAL.faction} rated games with it.` }) : "",
    !byRating && vs.length ? el("details", {}, el("summary", { textContent: "Record against each faction" }), el("div", { className: "table-wrap" }, el("table", { className: "an-table" },
      el("thead", {}, el("tr", {}, ...["You played", "Against", "Games", "Won-drawn-lost"].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...vs.map(([k, r]) => { const [a, b] = k.split("|"); return el("tr", {}, el("td", { textContent: name(a) }), el("td", { textContent: name(b) }), el("td", { textContent: r.games }), el("td", { textContent: wdl(r) })); }))))) : "");
}
function renderHistory(games) {
  const rows = [...games].sort((a, b) => (b.tournament_date ?? "").localeCompare(a.tournament_date ?? "") || b.round_n - a.round_n).slice(0, ui.historyAll ? 500 : 30);
  const lbl = { win: "Win", draw: "Draw", loss: "Loss" };
  const open = (g, pid, who) => viewGameList(g, pid, who);
  return el("section", { className: "an-panel" }, el("h2", { textContent: ofSubject("My games", n => `${n}'s games`) }),
    rows.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table" },
      el("thead", {}, el("tr", {}, ...["Date", "Tournament", "Round", "Opponent", "Factions", "VP", "Result", "Lists"].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...rows.map(g => el("tr", {}, el("td", { textContent: g.tournament_date ?? "-" }), el("td", { textContent: g.tournament_name + (g.rated ? "" : " (not rated)") }), el("td", { textContent: g.round_n }),
        el("td", { textContent: matchOf(g.opp_id) }), el("td", { textContent: g.faction ? `${facName(g.faction)}${g.opp_faction ? " v " + facName(g.opp_faction) : ""}` : "-" }),
        el("td", { textContent: g.vp_for == null ? "-" : `${g.vp_for}-${g.vp_against ?? 0}` }), el("td", { textContent: lbl[g.outcome] }),
        el("td", { className: "tn-actions" }, btn(viewingMe() ? "Mine" : "Theirs", () => open(g, subjectId(), ofSubject("My list", n => `${n}'s list`))), btn("Opponent's", () => open(g, g.opp_id, `${nameOf(g.opp_id)}'s list`))))))))
      : el("p", { className: "meta", textContent: "Games appear here once a round you played in has finished." }),
    games.length > 30 && !ui.historyAll ? btn("Show all games", () => { ui.historyAll = true; render(); }) : "",
    ui.viewList ? el("div", { className: "an-panel" }, el("h3", { textContent: ui.viewList.title }),
      ...(ui.viewList.code ? [el("p", { textContent: listSummary(ui.viewList.code) }), el("a", { href: `index.html#list=${ui.viewList.code}`, target: "_blank", rel: "noopener", textContent: "Open this list in the builder" })]
        : [el("p", { className: "meta", textContent: ui.viewList.reason })])) : "",
    "");
}
async function viewGameList(g, pid, who) {
  ui.viewList = { title: `${who} - ${g.tournament_name}, round ${g.round_n}`, code: null, reason: "Loading..." }; render();
  try {
    const code = await cloud.entryList(g.tournament_id, pid, g.game_id);
    ui.viewList.code = code; ui.viewList.reason = code ? "" : "This list is not visible to you (lists are private until you are matched with the player, and public once a tournament has finished).";
  } catch (err) { ui.viewList.reason = `Could not load it: ${problem(err)}`; }
  render();
}

// ---- directory of tournaments -----------------------------------------------

const regLabel = s => s.status === "finished" ? "Finished" : s.status === "running" ? "In progress"
  : s.listsLocked || !s.registrationOpen ? "Closed" : s.maxPlayers && s.players >= s.maxPlayers ? "Full" : "Open";
const playersLabel = s => `${s.maxPlayers ? `${s.players}/${s.maxPlayers}` : s.players} Players`;

async function searchDirectory() {
  ui.loading = true; render();
  try { ui.dir = await cloud.directory({ q: ui.dirQ, openOnly: ui.dirOpen, country: ui.dirCountry, format: ui.dirFormat, from: ui.dirFrom, to: ui.dirTo }); }
  catch (err) { ui.dir = []; ui.msg = `Could not load the directory: ${problem(err)}`; }
  ui.loading = false; render();
}
function tournamentTable(rows, extra = () => "", extraHead = []) {
  return el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
    el("thead", {}, el("tr", {}, ...["Name", "Format", "Date", "Location", "Points", "Players", "Registration", ...extraHead, ""].map(h => el("th", { textContent: h })))),
    el("tbody", {}, ...rows.map(s => el("tr", {}, el("td", { textContent: s.name }), el("td", { textContent: s.format === "team" ? `Team (${s.teamSize}s)` : "Individual" }), el("td", { textContent: s.date || "-" }), el("td", { textContent: s.location || "-" }),
      el("td", { textContent: s.points }), el("td", { textContent: playersLabel(s) }), el("td", { textContent: regLabel(s) }), ...extra(s),
      el("td", { className: "tn-actions" }, btn("Open", () => openTournament(s.id)), ...[].concat(extra.actions?.(s) ?? [])))))));
}
const countryOptions = (value, anyLabel) => [opt("", anyLabel, !value), ...(value && !COUNTRIES.some(([n]) => n === value) ? [opt(value, `${value} (please choose again)`, true)] : []), ...COUNTRIES.map(([n]) => opt(n, n, value === n))];
function renderDirectory() {
  const go = (key, v) => { ui[key] = v; searchDirectory(); };
  const filtered = ui.dirCountry || ui.dirFormat || ui.dirTo || ui.dirOpen || ui.dirQ || ui.dirFrom !== new Date().toISOString().slice(0, 10);
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Find a tournament" }),
    el("p", { className: "meta", textContent: "Anyone can browse and view tournaments. Sign in to ask to join one or to run your own. Tournaments are shown from today onwards; change the start date to see earlier ones." }),
    el("div", { className: "an-pick" },
      el("input", { type: "search", id: "dir-q", className: "paste", placeholder: "Search by name, city or venue", value: ui.dirQ, style: "flex:0 1 260px", onchange: e => go("dirQ", e.target.value) }),
      field("Country", el("select", { onchange: e => go("dirCountry", e.target.value) }, ...countryOptions(ui.dirCountry, "Any country"))),
      field("Format", el("select", { onchange: e => go("dirFormat", e.target.value) }, opt("", "Any", !ui.dirFormat), opt("individual", "Individual", ui.dirFormat === "individual"), opt("team", "Teams", ui.dirFormat === "team")))),
    el("div", { className: "an-pick" },
      field("Start date", el("input", { type: "date", value: ui.dirFrom, onchange: e => go("dirFrom", e.target.value) })),
      field("End date", el("input", { type: "date", value: ui.dirTo, onchange: e => go("dirTo", e.target.value) })),
      field("Open for registration only", el("input", { type: "checkbox", checked: ui.dirOpen, onchange: e => go("dirOpen", e.target.checked) })),
      btn("Search", () => { ui.dirQ = document.getElementById("dir-q").value; searchDirectory(); }),
      filtered ? btn("Clear filters", () => { Object.assign(ui, { dirQ: "", dirOpen: false, dirCountry: "", dirFormat: "", dirFrom: new Date().toISOString().slice(0, 10), dirTo: "" }); searchDirectory(); }) : ""),
    ui.loading && !ui.dir ? el("p", { className: "meta", textContent: "Loading..." })
      : ui.dir?.length ? tournamentTable(ui.dir) : el("p", { className: "meta", textContent: ui.dir ? "No tournaments match." : "" }));
}

// ---- my tournaments: the ones I run and the ones I have joined ---------------

async function loadMine() {
  ui.loading = true; render();
  try { ui.mine = await cloud.mine(); } catch (err) { ui.mine = { owned: [], joined: [] }; ui.msg = `Could not load your tournaments: ${problem(err)}`; }
  ui.loading = false; render();
}
let tform = { name: "", date: today(), country: "", city: "", venue: "", description: "", points: 40, maxPlayers: "", hideLists: false, draft: null, format: "individual", teamSize: 3 };
async function createTournament(f) {
  if (!f.name.trim()) { ui.msg = "Give the tournament a name."; return render(); }
  const t = { id: newId(), owner: myId(), name: f.name.trim(), date: f.date, country: f.country, city: f.city.trim(), venue: f.venue.trim(), location: placeText({ country: f.country, city: f.city, venue: f.venue }), description: f.description.trim(), points: f.points, plannedRounds: f.draft?.plannedRounds ?? 3,
    status: "setup", registrationOpen: true, maxPlayers: f.maxPlayers ? Math.max(2, +f.maxPlayers) : null, listsLocked: false, hideListsUntilRound1: !!f.draft?.hideListsUntilRound1,
    rules: JSON.parse(JSON.stringify(f.draft?.rules ?? defaultRules())),
    format: f.format === "team" ? "team" : "individual", teamSize: f.format === "team" ? f.teamSize : null, teams: [],
    players: [], requests: [], rounds: [] };
  try { await cloud.createTournament(t); } catch (err) { ui.msg = `Could not create the tournament: ${problem(err)}`; return render(); }
  ui.newTournament = false; tform = { ...tform, name: "", description: "" };
  ui.msg = isTeam(t) ? `Created ${t.name}. Team captains can now enter their squads.` : `Created ${t.name}. Players can now ask to join.`;
  await openTournament(t.id, { sub: "players" });
}
function renderMine() {
  const f = tform;
  f.draft ??= { rules: defaultRules(), plannedRounds: 3, rounds: [] };   // the rules the organiser is choosing for the new tournament
  f.draft.format = f.format;
  const form = ui.newTournament ? el("div", {},
    el("div", { className: "an-pick" },
      textInput(f.name, "Tournament name", v => { f.name = v; }, 240), el("input", { type: "date", value: f.date, onchange: e => { f.date = e.target.value; } }),
      field("Country", el("select", { onchange: e => { f.country = e.target.value; } }, ...countryOptions(f.country, "Choose country"))),
      textInput(f.city, "City", v => { f.city = v; }, 150), textInput(f.venue, "Venue", v => { f.venue = v; }, 190),
      field("Points", el("select", { onchange: e => { f.points = +e.target.value; } }, ...data.season.gameSize.map(n => opt(n, n, f.points === n)))),
      field("Player limit", el("input", { type: "number", min: 2, value: f.maxPlayers, placeholder: "none", style: "width:70px", onchange: e => { f.maxPlayers = e.target.value; } }))),
    el("div", { className: "an-pick" },
      field("Format", el("select", { onchange: e => { f.format = e.target.value; render(); } },
        opt("individual", "Individual", f.format === "individual"), opt("team", "Teams", f.format === "team"))),
      f.format === "team" ? field("Players per team", el("select", { onchange: e => { f.teamSize = +e.target.value; } }, ...[2, 3, 4].map(n => opt(n, n, f.teamSize === n)))) : "",
      f.format === "team" ? el("span", { className: "meta", textContent: "Teams sign up under a captain. Each round pairs team against team, and the players within each match-up are paired one-to-one." }) : ""),
    el("h3", { textContent: "Rules" }),
    ...rulesFields(f.draft, false, render),
    ...gameModeFields(f.draft, render),
    el("div", { className: "an-pick" }, el("textarea", { className: "paste", rows: 2, placeholder: "Description (venue, time, anything players should know)", style: "flex:1 1 360px", onchange: e => { f.description = e.target.value; } }, f.description)),
    el("div", { className: "an-pick" }, btn("Create", () => createTournament(tform)), btn("Cancel", () => { ui.newTournament = false; ui.msg = ""; render(); })))
    : btn("New tournament", () => { ui.newTournament = true; ui.msg = ""; render(); });
  const m = ui.mine;
  const owned = m ? el("div", {}, el("h3", { textContent: "Tournaments I run" }),
    m.owned.length ? tournamentTable(m.owned, Object.assign(s => [el("td", { className: "cap", textContent: s.status })],
      { actions: s => sure(`delt:${s.id}`, "Delete", async () => {
        try { await cloud.deleteTournament(s.id); ui.msg = `Deleted ${s.name}.`; await loadMine(); } catch (err) { ui.msg = `Could not delete: ${problem(err)}`; render(); } }) }), ["Status"])
      : el("p", { className: "meta", textContent: "You are not running any tournaments yet." })) : "";
  const joined = m ? el("div", {}, el("h3", { textContent: "Tournaments I have asked to join" }),
    m.joined.length ? tournamentTable(m.joined, s => [el("td", { className: "cap", textContent: s.myStatus === "approved" ? "Approved" : s.myStatus === "declined" ? "Declined" : "Waiting for approval" })], ["My place"])
      : el("p", { className: "meta", textContent: "You have not asked to join any tournaments. Find one in the directory." })) : "";
  return el("section", { className: "an-panel" }, el("h2", { textContent: "My tournaments" }), form, ui.loading && !m ? el("p", { className: "meta", textContent: "Loading..." }) : "", owned, joined);
}

// ---- opening a tournament -------------------------------------------------

const urlFor = id => `${location.pathname}${id ? `?t=${id}` : ""}`;
function stopWatching() { ui.stopWatching?.(); ui.stopWatching = null; }
function absorb(list) { list.forEach(p => people.set(p.id, p)); }

async function openTournament(id, { push = true, sub } = {}) {
  stopWatching();
  ui.tid = id; ui.t = null; ui.loading = true; ui.openKills = null; ui.drawWarnings = []; ui.confirm = null;
  if (push) history.pushState({}, "", urlFor(id));
  render();
  try {
    const r = await cloud.load(id);
    if (!r) { ui.tid = null; ui.msg = "That tournament is not available. The link may be wrong."; history.replaceState({}, "", urlFor(null)); ui.loading = false; return render(); }
    absorb(r.people);
    ui.t = r.t;
    if (isOrganiser(r.t)) {
      cloud.baseline(r.t);
      const pending = storeGet(PENDING_KEY, null);   // changes made offline that never reached the database
      if (pending?.t?.id === id) { ui.t = pending.t; ui.msg = "Restored changes that had not been saved yet."; cloud.schedule(ui.t); }
    }
    ui.sub = sub ?? (isOrganiser(ui.t) ? (ui.t.status === "setup" ? "players" : "rounds") : myOpenGame(ui.t) ? "game" : "overview");
    ui.stopWatching = cloud.watch(id, refresh);
  } catch (err) { ui.tid = null; ui.msg = `Could not open the tournament: ${problem(err)}`; }
  ui.loading = false; render();
}
function closeTournament(push = true) {
  stopWatching(); ui.t = null; ui.tid = null; ui.openKills = null;
  if (push) history.pushState({}, "", urlFor(null));
}
// bring the open tournament up to date after someone else changed it
async function refresh() {
  const t = ui.t;
  if (!t || cloud._reports.size) return;   // my own report is still on its way
  try {
    if (cloud.dirty()) { await cloud.flush(); if (cloud.dirty()) return; }
    const r = await cloud.load(t.id);
    if (!r || ui.t?.id !== t.id || cloud.dirty()) return;
    absorb(r.people);
    const hadGame = !!myOpenGame(t);
    ui.t = r.t;
    if (isOrganiser(r.t)) cloud.baseline(r.t);
    else if (!hadGame && myOpenGame(r.t) && ui.sub !== "game") ui.sub = "game";   // a round has just started for this player
    renderSoon();
  } catch { /* the next change tries again */ }
}
// redraw, but not while someone is typing in a field (it would lose what they typed)
function renderSoon() {
  const a = document.activeElement;
  if (a && a.closest?.("#app") && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) { ui.renderPending = true; return; }
  render();
}
document.addEventListener("focusout", () => { if (ui.renderPending) { ui.renderPending = false; setTimeout(render, 50); } });

// ---- my entry: asking to join and choosing a list ----------------------------

async function askToJoin(t) {
  try { await cloud.requestJoin(t.id); t.requests.push({ pid: myId(), status: "pending", listCode: null, listCode2: null }); ui.msg = "Request sent. The organiser will approve it. You can choose your list now."; }
  catch (err) { ui.msg = `Could not send the request: ${problem(err)}`; }
  render();
}
async function startTeam(t) {
  const name = (ui.teamName ?? "").trim();
  if (!name) { ui.msg = "Give your team a name."; return render(); }
  try {
    const id = await cloud.createTeam(t.id, name);
    t.teams.push({ id, name, captain: myId() }); t.requests.push({ pid: myId(), status: "pending", listCode: null, listCode2: null, teamId: id, teamOk: true });
    ui.teamName = ""; ui.msg = `${name} is entered. You are the captain: ask your teammates to join it here, then accept them. The organiser approves the squad.`;
  } catch (err) { ui.msg = `Could not create the team: ${problem(err)}`; }
  render();
}
async function joinTeam(t, team) {
  try { await cloud.requestJoinTeam(t.id, team.id); t.requests.push({ pid: myId(), status: "pending", listCode: null, listCode2: null, teamId: team.id, teamOk: false }); ui.msg = `Asked to join ${team.name}. Their captain needs to accept you.`; }
  catch (err) { ui.msg = `Could not join the team: ${problem(err)}`; }
  render();
}
async function acceptMember(t, pid) {
  try { await cloud.acceptMember(t.id, pid); const r = t.requests.find(x => x.pid === pid); if (r) r.teamOk = true; ui.msg = `${nameOf(pid)} is on the team.`; }
  catch (err) { ui.msg = `Could not accept: ${problem(err)}`; }
  render();
}
async function removeMember(t, pid) {
  try { await cloud.removeRegistration(t.id, pid); t.requests = t.requests.filter(r => r.pid !== pid); t.players = t.players.filter(p => p.pid !== pid); ui.msg = `${nameOf(pid)} has been removed from the team.`; }
  catch (err) { ui.msg = `Could not remove them: ${problem(err)}`; }
  render();
}
async function disband(t, team) {
  try { await cloud.disbandTeam(team.id); t.teams = t.teams.filter(x => x.id !== team.id); t.requests = t.requests.filter(r => r.teamId !== team.id); t.players = t.players.filter(p => p.teamId !== team.id); ui.msg = `${team.name} has been disbanded.`; }
  catch (err) { ui.msg = `Could not disband the team: ${problem(err)}`; }
  render();
}
async function withdraw(t) {
  try { await cloud.withdraw(t.id); t.players = t.players.filter(p => p.pid !== myId()); t.requests = t.requests.filter(p => p.pid !== myId()); ui.msg = "You have left this tournament."; }
  catch (err) { ui.msg = `Could not withdraw: ${problem(err)}`; }
  render();
}
async function chooseList(t, code, slot = 1) {
  if (!listInfo(code)) { ui.msg = "That doesn't look like a share link."; return render(); }
  const e = myEntry(t), meta = listMeta(code);
  try {
    let note = "";
    if (slot === 2) {
      if (!e?.listCode) { ui.msg = "Choose your first list before your second."; return render(); }
      const first = listInfo(e.listCode);
      if (first && listInfo(code).list.faction !== first.list.faction) { ui.msg = `Both lists must be of the same faction. Your first list is ${first.faction}.`; return render(); }
      await cloud.setList(t.id, myId(), code, meta, 2);
      if (e) e.listCode2 = code;
    } else {
      const second = e?.listCode2 ? listInfo(e.listCode2) : null;
      const drop = !!second && second.list.faction !== listInfo(code).list.faction;
      await cloud.setList(t.id, myId(), code, meta, 1, { clearSecond: drop });
      if (e) { e.listCode = code; if (drop) { e.listCode2 = null; note = " Your second list was a different faction, so it has been cleared. Choose it again."; } }
    }
    const problems = lockProblems(t, code);
    ui.msg = `List ${slot} saved.` + (problems.length ? ` It does not pass yet: ${problems.join("; ")}.` : " It passes every check.") + note;
    ui[slot === 2 ? "pasteList2" : "pasteList"] = "";
  } catch (err) { ui.msg = `Could not save the list: ${problem(err)}`; }
  render();
}
function listSummary(code) {
  const info = listInfo(code);
  return info ? `${info.name ? info.name + ": " : ""}${info.faction}${info.commander ? `, ${info.commander}` : ""}, ${info.points}/${info.list.gameSize} points` : "";
}
function renderEntry(t) {
  const title = el("h2", { textContent: "List Submission" });
  if (!cloud.user) return el("section", { className: "an-panel" }, title, el("p", { className: "meta", textContent: "Sign in to ask to join this tournament." }),
    btn("Sign in", () => { closeTournament(); ui.tab = "signin"; render(); }));
  if (!me) return el("section", { className: "an-panel" }, title, el("p", { className: "meta", textContent: "Create your profile first, then you can ask to join." }),
    btn("Create profile", () => { closeTournament(); ui.tab = "profile"; render(); }));
  const e = myEntry(t), approved = t.players.some(p => p.pid === myId());
  if (isTeam(t) && !e) {
    const closed = !t.registrationOpen || t.listsLocked || t.status !== "setup";
    if (closed) return el("section", { className: "an-panel" }, title, el("p", { className: "meta", textContent: "Registration for this tournament is closed." }));
    const open = t.teams.filter(x => teamMembers(t, x.id).length < t.teamSize);
    return el("section", { className: "an-panel" }, title,
      el("p", { className: "meta", textContent: "Players cannot enter on their own. Your team captain enters the squad as a whole; teammates then ask to join that team." }),
      el("h3", { textContent: "I am the captain" }),
      el("div", { className: "an-pick" }, el("input", { type: "text", className: "paste", placeholder: "Team name", value: ui.teamName ?? "", style: "flex:0 1 240px", onchange: e2 => { ui.teamName = e2.target.value; } }),
        btn("Enter a team", () => startTeam(t))),
      el("h3", { textContent: "I am joining a team" }),
      open.length ? el("div", { className: "an-pick" }, ...open.map(x => btn(`Join ${x.name} (captain ${nameOf(x.captain)})`, () => joinTeam(t, x))))
        : el("p", { className: "meta", textContent: "No teams have entered yet, or all of them are full." }));
  }
  if (!e) {
    const full = t.maxPlayers && t.players.length >= t.maxPlayers;
    const closed = !t.registrationOpen || t.listsLocked || t.status !== "setup";
    return el("section", { className: "an-panel" }, title,
      closed ? el("p", { className: "meta", textContent: "Registration for this tournament is closed." })
        : el("div", {}, el("p", { className: "meta", textContent: full ? "The tournament is at its player limit. You can still ask; the organiser decides." : "Ask to join. The organiser approves each request." }), btn("Ask to join", () => askToJoin(t))));
  }
  const team = isTeam(t) ? myTeam(t) : null, captain = !!team && team.captain === myId();
  const status = e.status === "declined" ? "The organiser has declined your request." : approved ? "You are in this tournament."
    : team && !e.teamOk ? `You have asked to join ${team.name}. Their captain needs to accept you.` : "Your request is waiting for the organiser's approval.";
  const editable = !t.listsLocked && e.status !== "declined";
  const teamBox = team ? el("div", {}, el("h3", { textContent: `Team: ${team.name}${captain ? " (you are the captain)" : ""}` }),
    el("ul", { className: "meta" }, ...teamMembers(t, team.id).map(m => el("li", {},
      `${nameOf(m.pid)}${m.pid === team.captain ? " - captain" : ""}${m.status === "approved" ? " - approved" : m.teamOk ? " - accepted, waiting for the organiser" : " - waiting for the captain"} `,
      captain && !m.teamOk ? btn("Accept", () => acceptMember(t, m.pid)) : "",
      captain && m.pid !== myId() && !t.listsLocked ? btn("Remove to replace", () => removeMember(t, m.pid)) : ""))),
    teamMembers(t, team.id).length < t.teamSize ? el("p", { className: "meta", textContent: `Room for ${t.teamSize - teamMembers(t, team.id).length} more. Teammates find this tournament and choose "Join ${team.name}". To swap a player before the organiser locks the lists, remove them and let their replacement join. After that, ask the organiser.` }) : "") : "";
  const waiting = e.status !== "declined" && !(team && !e.teamOk);   // the plain "waiting" case is covered by the text below
  return el("section", { className: "an-panel" }, title, waiting ? "" : el("p", { textContent: status }), teamBox,
    el("p", { textContent: "Each player enters two lists belonging to the same faction." }),
    el("p", { textContent: "Once submitted, the organiser will then approve or decline your application." }),
    entryLists(t, e, editable),
    t.listsLocked ? el("p", { className: "meta", textContent: "Lists are locked. They can no longer be changed." }) : "",
    entryButtons(t, e, editable, approved));
}
// Back and Submit under the sign-up lists. Choices are saved as they are made; Submit checks both lists and returns to the tournaments.
async function submitEntry(t) {
  const e = myEntry(t), problems = e ? entryProblems(t, e) : ["You have no entry."];
  if (problems.length) { ui.msg = `Your entry is not complete yet: ${problems.join("; ")}.`; return render(); }
  const approved = t.players.some(p => p.pid === myId());
  closeTournament(); ui.tab = "mine";
  ui.msg = approved ? "Your lists are saved." : "Entry submitted. The organiser will review your request.";
  await enterTab();
}
function entryButtons(t, e, editable, approved) {
  const problems = editable ? entryProblems(t, e) : [];
  const back = btn("Back", async () => { closeTournament(); ui.msg = ""; await enterTab(); });
  if (!editable) return el("div", { className: "an-pick" }, back);
  return el("div", {},
    el("p", { className: "meta", textContent: problems.length ? `Before you can submit: ${problems.join("; ")}.` : "Press 'Submit' when both lists are selected. You can come back and change them until the tournament organiser locks the lists." }),
    el("div", { className: "an-pick" }, back, el("button", { className: "row-btn submit-btn", textContent: "Submit", disabled: problems.length > 0, onclick: () => submitEntry(t) })));
}
// ---- sign-up: faction first, then two list cards ------------------------------
// the cards of a list code, built the same way the list builder does (it works on the shared `list`)
function cardsFor(code, pick) {
  const saved = list;
  try { list = decodeList(code); return list ? pick().filter(Boolean) : []; } finally { list = saved; }
}
function openCardView(title, cards) {
  if (!cards.length) { ui.msg = "There are no cards to show for that row yet."; return render(); }
  ui.cardView = { title, cards, index: 0 }; render();
}
function stepCardView(n) { const v = ui.cardView; if (v) { v.index = (v.index + n + v.cards.length) % v.cards.length; render(); } }
function renderCardView() {
  const v = ui.cardView; if (!v) return "";
  const card = v.cards[v.index], close = () => { ui.cardView = null; render(); };
  const overlay = el("div", { className: "overlay" });
  overlay.onclick = e => { if (e.target === overlay) close(); };
  const nav = (txt, n) => el("button", { className: "nav", textContent: txt, onclick: () => stepCardView(n), style: v.cards.length > 1 ? "" : "visibility:hidden" });
  overlay.append(el("div", { className: "gallery" },
    el("div", { className: "menu-head" }, el("h2", { textContent: `${v.title}: ${card.name}` }), el("button", { textContent: "Close", onclick: close })),
    el("div", { className: "gallery-body" }, nav("‹", -1), cardPicture(card, 68), nav("›", 1)),
    el("p", { className: "gallery-count", textContent: `${v.index + 1} / ${v.cards.length} - ${card.label}` })));
  return overlay;
}
const andList = a => (a.length > 1 ? `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}` : a[0] ?? "");
// a list laid out like the builder: a big unit tile with its attachments beside it, row by row
// "Robb Stark, the Young Wolf": the commander and nickname, which is how a list is named in a game
function listTitle(code, slot) {
  const info = listInfo(code), l = info.list;
  const cmdr = data.commandersById.get(l.commander) ?? (typeof unitCommander === "function" ? unitCommander(l) : null);
  return cmdr?.name ? `${cmdr.name}${cmdr.nickname ? `, ${cmdr.nickname}` : ""}` : (info.name || `List ${slot}`);
}
function listView(code, slot, opts = {}) {   // opts.compact: the in-game view, titled by commander and without the faction (both lists share one)
  const info = listInfo(code), l = info.list;
  const title = listTitle(code, slot);
  const pts = n => el("span", { className: "tile-points", textContent: n });
  const filled = (folder, model, size, points) => {
    const tile = artTile(folder, model); tile.classList.add("filled", size); tile.disabled = true;
    tile.title = model.nickname ? `${model.name} - ${model.nickname}` : model.name;
    tile.append(pts(points)); return tile;
  };
  const rows = l.entries.map((entry, i) => {
    const u = entry.unit ? data.unitsById.get(entry.unit) : null;
    const costs = attachmentCosts(entry, l);
    const small = [], withNames = [];
    if (attachedCommander(l, i)) { const c = fieldCommander(l) ?? commanderOf(l); if (c) withNames.push(`${c.name} (C)`); if (c) small.push(el("div", { className: "slot small" }, commanderTile(c))); }
    costs.forEach(c => small.push(el("div", { className: "slot small" }, filled(["attachments", "units"], c.attachment, "small", c.cost))));
    if (!u && !small.length) return null;
    const isCmdUnit = unitCommander(l) && l.commanderUnit === i;
    return el("div", { className: "slot-row" },
      u ? el("div", { className: "slot big" }, filled("units", u, "big", isCmdUnit ? unitCommander(l).points : rowCost(l, i))) : "",
      el("div", { className: "attach-col" }, ...small),   // always there, so the text lines up from row to row
      el("div", { className: "unit-info" }, u ? el("h3", { textContent: u.name }) : "",
        el("p", { className: "meta", textContent: `${rowCost(l, i) + costs.reduce((n, c) => n + c.cost, 0)} pts${withNames.length || costs.length ? ` with ${andList([...withNames, ...costs.map(c => c.attachment.name)])}` : ""}` }),
        el("button", { className: "row-btn", textContent: "View cards", onclick: () => openCardView(u?.name ?? `Row ${i + 1}`, cardsFor(code, () => rowCards(i))) })));
  }).filter(Boolean);
  const ncus = (l.ncus ?? []).map(id => data.unitsById.get(id)).filter(Boolean);
  return el("div", { className: "entry-list" },
    el("h4", { textContent: opts.compact ? title : (info.name || `List ${slot}`) }),
    el("div", { className: "entry-meta-row" },
      el("p", { className: "meta", textContent: opts.compact ? `List ${slot} · ${info.points}/${l.gameSize} points` : `${info.faction}${info.commander ? ` · Commander: ${info.commander}` : ""} · ${info.points}/${l.gameSize} points` }),
      btn("View Tactics Deck", () => openCardView("Tactics deck", tacticsCards(buildDeck(l))))),
    rows.length ? el("h3", { className: "entry-sub", textContent: "Combat Units" }) : "",
    ...rows,
    ncus.length ? el("h3", { className: "entry-sub", textContent: "Non-Combat Units" }) : "",
    ...ncus.map(n => el("div", { className: "slot-row" },
      el("div", { className: "slot big" }, filled(["attachments", "units"], n, "big", ncuCost(l, n.id))),
      el("div", { className: "unit-info" }, el("h3", { textContent: n.name }), el("p", { className: "meta", textContent: `${ncuCost(l, n.id)} pts` }),
        el("button", { className: "row-btn", textContent: "View cards", onclick: () => openCardView(n.name, cardsFor(code, () => [modelCard(n.id, "Non-Combat Unit"), ...(modelById(n.id)?.extraCards ?? []).map(x => extraCard(x, "Non-Combat Unit"))])) })))),
    el("div", { className: "an-pick" }, el("a", { className: "row-btn", href: `index.html#list=${code}`, target: "_blank", rel: "noopener", textContent: "Open in builder" })));
}
const factionOfCode = code => (code ? listInfo(code)?.list.faction : null) ?? null;
// the faction chosen on this sign-up: what the player clicked, else the faction of their first list
function entryFaction(t, e) { return ui.entryFaction?.tid === t.id ? ui.entryFaction.id : factionOfCode(e.listCode); }
function entryFactionRow(t, e, editable) {
  const sel = entryFaction(t, e), row = el("div", { className: "faction-row" });
  [...data.factionsById.values()].filter(f => f.id !== "neutral").forEach(f => {
    const tile = artTile("factions", f, () => { ui.entryFaction = { tid: t.id, id: f.id }; render(); }, "png");
    if (sel === f.id) tile.classList.add("selected");
    if (!editable) tile.disabled = true;
    row.append(tile);
  });
  return row;
}
function entrySlot(t, e, slot, editable, sel) {
  const code = listCodeOf(e, slot), first = factionOfCode(e.listCode), key = slot === 2 ? "pasteList2" : "pasteList";
  const fits = !!code && factionOfCode(code) === sel;
  const needFirst = slot === 2 && first !== sel;   // the second list waits for a first list of the chosen faction
  const problems = fits ? lockProblems(t, code) : [];
  const saved = sel ? savedLists().filter(sv => factionOfCode(sv.code) === sel) : [];
  const facName2 = sel ? data.factionsById.get(sel)?.name : "";
  const status = fits ? (problems.length ? ["Not valid yet", "warn"] : ["Chosen", "ok"]) : ["Pick one", "todo"];
  const card = el("div", { className: `entry-slot ${fits ? (problems.length ? "bad" : "ok") : "todo"}` },
    el("div", { className: "entry-slot-head" }, el("h3", { textContent: `List ${slot}` }), el("span", { className: `badge ${status[1]}`, textContent: status[0] })));
  if (!sel) { card.append(el("p", { className: "meta", textContent: "Choose your faction first." })); return card; }
  if (editable && !needFirst) {
    const current = fits ? saved.find(sv => sv.code === code) : null;
    card.append(field("Saved list", el("select", { onchange: e2 => { if (e2.target.value) chooseList(t, e2.target.value, slot); } },
      opt("", saved.length ? `- choose a ${facName2} list -` : `(no saved ${facName2} lists in this browser)`, !current),
      ...saved.map(sv => opt(sv.code, sv.name, sv.code === code)),
      fits && !current ? opt(code, `${listInfo(code).name || "Pasted list"} (pasted link)`, true) : "")));
  }
  if (needFirst) card.append(el("p", { className: "meta", textContent: first && first !== sel ? `Your saved List 1 is a different faction. Choose a ${facName2} List 1 first.` : "Choose List 1 first." }));
  else if (!fits && code) card.append(el("p", { className: "warn", textContent: `Currently saved: ${listSummary(code)}. That is not ${facName2}, so choose a ${facName2} list to replace it.` }));
  if (fits) {
    if (problems.length) card.append(el("p", { className: "warn", textContent: `Not valid yet: ${problems.join("; ")}.` }));
    card.append(listView(code, slot));
  } else if (!needFirst && !code) card.append(el("p", { className: "meta", textContent: "No list chosen yet." }));
  if (editable && !needFirst) card.append(el("div", { className: "an-pick" },
    el("input", { type: "text", className: "paste", placeholder: "or paste a share link", value: ui[key] ?? "", onchange: e2 => { ui[key] = e2.target.value; chooseList(t, codeFromText(e2.target.value), slot); } })));
  return card;
}
function entryLists(t, e, editable) {
  const sel = entryFaction(t, e);
  const chosen = [1, 2].filter(n => { const c = listCodeOf(e, n); return c && factionOfCode(c) === sel && !lockProblems(t, c).length; }).length;
  return el("div", {},
    el("h3", { textContent: "Faction" }),
    el("p", { textContent: "Select your faction:" }),
    entryFactionRow(t, e, editable),
    el("div", { className: "entry-head" }, el("h3", { textContent: "Your lists" }), el("span", { className: `badge ${chosen === 2 ? "ok" : "todo"}`, textContent: `${chosen} of 2 lists ready` })),
    el("div", { className: "entry-cards" }, entrySlot(t, e, 1, editable, sel), entrySlot(t, e, 2, editable, sel)));
}

// the people taking part, shown to everyone
function renderRoster(t) {
  const team = isTeam(t), ordered = team ? [...t.players].sort((x, y) => teamLabel(t, x.teamId).localeCompare(teamLabel(t, y.teamId))) : t.players;
  const rows = ordered.map(p => {
    const info = listInfo(p.listCode);
    return el("tr", { className: p.dropped ? "dropped" : "" }, ...(team ? [el("td", { textContent: teamLabel(t, p.teamId) + (teamById(t, p.teamId)?.captain === p.pid ? " (captain)" : "") })] : []), personCell(p.pid), el("td", { textContent: profile(p.pid)?.club || "-" }), el("td", { textContent: profile(p.pid)?.country || "-" }),
      el("td", { textContent: info?.faction ?? "" }), el("td", { textContent: commandersOf(p) }),
      el("td", {}, ...listLinks(p)));
  });
  const hidden = t.status === "finished" ? "" : "Army lists stay private until you are matched with an opponent, who then sees both of your lists. Everyone can see them once the tournament has finished.";
  return el("section", { className: "an-panel" }, el("h2", { textContent: `Players (${t.players.length}${t.maxPlayers ? `/${t.maxPlayers}` : ""})` }),
    hidden ? el("p", { className: "meta", textContent: hidden }) : "",
    t.players.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
      el("thead", {}, el("tr", {}, ...[...(team ? ["Team"] : []), "Player", "Club", "Country", "Faction", "Commander", ""].map(h => el("th", { textContent: h })))), el("tbody", {}, ...rows)))
      : el("p", { className: "meta", textContent: "No players have been approved yet." }));
}
// does this tournament count for ratings?
function ratedNote(t) {
  const n = t.players.length;
  const text = n >= MIN_RATED_PLAYERS ? `Counts for player ratings (${n} players).`
    : `Counts for player ratings once it has ${MIN_RATED_PLAYERS} or more players (it has ${n}).`;
  return el("p", { className: "meta", textContent: text });
}
function renderOverview(t) {
  return [el("section", { className: "an-panel" }, ratedNote(t)), gameModesPanel(t), t.description ? el("section", { className: "an-panel" }, el("h2", { textContent: "About this tournament" }), el("p", { textContent: t.description, style: "white-space:pre-wrap" })) : "", lockInReminder(t), confirmReminder(t), renderEntry(t), renderRoster(t)];
}

// ---- organiser: players -----------------------------------------------------

// approve, decline, remove or drop: each is saved straight away
async function applyPlayer(t, pid, patch) {
  await cloud.setRegistration(t.id, pid, patch);
  const inPlayers = t.players.find(p => p.pid === pid), inReqs = t.requests.find(p => p.pid === pid);
  if (patch.status === "approved" && inReqs) { t.requests = t.requests.filter(r => r !== inReqs); t.players.push({ pid, dropped: false, listCode: inReqs.listCode, listCode2: inReqs.listCode2 ?? null, teamId: inReqs.teamId ?? null }); }
  else if (patch.status === "declined" && inPlayers) { t.players = t.players.filter(p => p !== inPlayers); t.requests.push({ pid, status: "declined", listCode: null, listCode2: null, teamId: inPlayers.teamId ?? null, teamOk: true }); }
  else if (patch.status && inReqs) inReqs.status = patch.status;
  else if ("dropped" in patch && inPlayers) inPlayers.dropped = patch.dropped;
}
// organiser: bring in a substitute for a player (a teammate or anyone else with a profile). A game still open takes the substitute's seat.
async function findSubs() {
  const t = ui.t, q = (ui.subQ ?? "").trim();
  if (q.length < 2) { ui.subResults = []; ui.msg = "Type at least two letters of a nickname."; return render(); }
  try { ui.subResults = await cloud.findProfiles(t.id, q); ui.msg = ui.subResults.length ? "" : "Nobody found. They need to have created a profile."; } catch (err) { ui.msg = `Could not search: ${problem(err)}`; }
  render();
}
async function substitute(t, oldPid, sub) {
  const code = codeFromText(ui.subList ?? "");
  if (ui.subList?.trim() && !listInfo(code)) { ui.msg = "That doesn't look like a share link. Leave it empty to add the list later."; return render(); }
  try {
    const old = t.players.find(p => p.pid === oldPid);
    await cloud.substitute(t.id, oldPid, sub.id);
    people.set(sub.id, sub);
    const code2 = codeFromText(ui.subList2 ?? "") || code;
    if (code2 && code2 !== code && listInfo(code2)?.list.faction !== listInfo(code)?.list.faction) throw new Error("Both lists must be of the same faction.");
    if (code) { await cloud.setList(t.id, sub.id, code, listMeta(code)); await cloud.setList(t.id, sub.id, code2, listMeta(code2), 2); }
    if (old) old.dropped = true;
    t.requests = t.requests.filter(r => r.pid !== sub.id);
    t.players = t.players.filter(p => p.pid !== sub.id).concat({ pid: sub.id, dropped: false, listCode: code || null, listCode2: code ? code2 : null, teamId: old?.teamId ?? null });
    const open = t.rounds.at(-1) && !t.rounds.at(-1).done ? t.rounds.at(-1) : null;
    let seated = false;
    for (const g of open?.tables ?? []) for (const s of ["a", "b"]) if (g[s] === oldPid) {
      g[s] = sub.id; seated = true; g.killedByA = []; g.killedByB = []; g.modA = g.modB = 0; g.result = g.b === null ? "a" : null; g.manual = false; g.vpA = g.vpB = null; g.submittedBy = null; g.confirmed = false;
      g.lockedA = g.lockedB = false; g.pickA = g.pickB = null;   // the substitute locks in their own list (the database clears the old lock-ins)
    }
    ui.replacing = null; ui.subQ = ""; ui.subList = ""; ui.subList2 = ""; ui.subResults = [];
    commit(`${nameOf(sub.id)} is in for ${nameOf(oldPid)}${seated ? " and has taken their seat in the open round (that game's record was cleared)" : ""}${code ? "" : ". Add their list in the Players tab, then lock lists again if needed"}.`);
  } catch (err) { ui.msg = `Could not substitute: ${problem(err)}`; render(); }
}
function renderReplace(t) {
  const old = ui.replacing; if (!old) return "";
  return el("section", { className: "an-panel" }, el("h2", { textContent: `Replace ${nameOf(old)}` }),
    el("p", { className: "meta", textContent: "Find the substitute by nickname. They do not have to be on the team or in the tournament; they only need a profile. They join " + (isTeam(t) ? "the same team" : "in the same place") + ", and an open game of the player they replace is handed over to them." }),
    el("div", { className: "an-pick" },
      el("input", { type: "search", id: "sub-q", className: "paste", placeholder: "Nickname", value: ui.subQ ?? "", style: "flex:0 1 220px", onchange: e => { ui.subQ = e.target.value; findSubs(); } }),
      btn("Search", () => { ui.subQ = document.getElementById("sub-q").value; findSubs(); }),
      el("input", { type: "text", className: "paste", placeholder: "Their first list's share link (optional)", value: ui.subList ?? "", style: "flex:1 1 240px", onchange: e => { ui.subList = e.target.value; } }),
      el("input", { type: "text", className: "paste", placeholder: "Second list's link (blank = the same list twice)", value: ui.subList2 ?? "", style: "flex:1 1 240px", onchange: e => { ui.subList2 = e.target.value; } })),
    el("div", { className: "an-pick" }, ...(ui.subResults ?? []).map(p => btn(`Use ${p.nickname}${p.club ? ` (${p.club})` : ""}`, () => { people.set(p.id, p); substitute(t, old, p); }))),
    btn("Cancel", () => { ui.replacing = null; ui.subResults = []; render(); }));
}
async function setPlayer(t, pid, patch, message) {
  try { await applyPlayer(t, pid, patch); ui.msg = message; } catch (err) { ui.msg = `Could not save that: ${problem(err)}`; }
  render();
}
// team events: approve every accepted member of a squad in one go
async function approveTeam(t, team) {
  const todo = t.requests.filter(r => r.teamId === team.id && r.status === "pending" && r.teamOk);
  try { for (const r of todo) await applyPlayer(t, r.pid, { status: "approved" }); ui.msg = `Approved ${team.name} (${todo.length} player${todo.length === 1 ? "" : "s"}).`; }
  catch (err) { ui.msg = `Could not approve the whole team: ${problem(err)}`; }
  render();
}
function lockLists(t) {
  const bad = active(t).map(p => [p, entryProblems(t, p)]).filter(([, pr]) => pr.length);
  if (bad.length) { ui.msg = `Lists cannot be locked yet: ${bad.map(([p, pr]) => `${nameOf(p.pid)} (${pr[0]})`).join("; ")}.`; return render(); }
  t.listsLocked = true;
  cloud.syncEntryMeta(t.id, active(t).map(p => ({ pid: p.pid, ...listMeta(p.listCode), second: p.listCode2 ? listMeta(p.listCode2) : null }))).catch(err => { ui.msg = `Lists locked, but faction records could not be updated: ${problem(err)}`; render(); });
  commit("Lists locked. Each player's opponent sees both of their lists once they are matched; everyone can see them when the tournament finishes.");
}
function renderPlayers(t) {
  const full = !!t.maxPlayers && t.players.length >= t.maxPlayers, started = t.rounds.length > 0, ended = t.status === "finished";
  const waiting = t.requests.filter(r => r.status === "pending"), declined = t.requests.filter(r => r.status === "declined");
  const reqRows = [...waiting, ...declined].map(r => {
    const info = listInfo(r.listCode), problems = entryProblems(t, r), declinedRow = r.status === "declined";
    return el("tr", { className: declinedRow ? "dropped" : "" }, ...(isTeam(t) ? [el("td", { textContent: teamLabel(t, r.teamId) + (r.teamOk ? "" : " (not accepted by captain)") })] : []), personCell(r.pid, true), el("td", { textContent: profile(r.pid)?.club || "-" }),
      el("td", { textContent: info?.faction ?? "-" }), el("td", { textContent: commandersOf(r) || (info ? "-" : "") }), el("td", { textContent: info ? `${info.points}/${info.list.gameSize}` : "-" }),
      el("td", { className: declinedRow || problems.length ? "meta" : "ok", textContent: declinedRow ? "Declined" : problems.length ? (info ? `Problem: ${problems[0]}` : "No list") : "OK" }),
      el("td", { className: "tn-actions" }, ...listLinks(r),
        btn("Approve", () => setPlayer(t, r.pid, { status: "approved" }, `Approved ${nameOf(r.pid)}.`), full || t.listsLocked || (isTeam(t) && !r.teamOk) || !(r.listCode && r.listCode2)),
        r.status === "pending" ? btn("Decline", () => setPlayer(t, r.pid, { status: "declined" }, `Declined ${nameOf(r.pid)}.`)) : el("span", { className: "row-btn ghost", textContent: "Decline", "aria-hidden": "true" })));
  });
  const rows = t.players.map(p => {
    const info = listInfo(p.listCode), problems = entryProblems(t, p);
    return el("tr", { className: p.dropped ? "dropped" : "" }, ...(isTeam(t) ? [el("td", { textContent: teamLabel(t, p.teamId) })] : []), personCell(p.pid, true), el("td", { textContent: profile(p.pid)?.club || "-" }),
      el("td", { textContent: info?.faction ?? "-" }), el("td", { textContent: commandersOf(p) || (info ? "-" : "") }), el("td", { textContent: info ? `${info.points}/${info.list.gameSize}` : "-" }),
      el("td", { className: problems.length ? "meta" : "ok", textContent: problems.length ? (info ? `Problem: ${problems[0]}` : "No list") : "OK" }),
      el("td", { className: "tn-actions" }, ...listLinks(p),
        ended || !started ? "" : btn("Replace", () => { ui.replacing = p.pid; ui.subResults = []; ui.subQ = ""; ui.subList = ""; ui.subList2 = ""; render(); }),
        ended || !(started || p.dropped) ? "" : btn(p.dropped ? "Reinstate" : "Drop", () => setPlayer(t, p.pid, { dropped: !p.dropped }, p.dropped ? `${nameOf(p.pid)} is back in.` : `${nameOf(p.pid)} has dropped out.`)),
        started ? "" : sure(`remp:${p.pid}`, "Remove", () => setPlayer(t, p.pid, { status: "declined" }, `Removed ${nameOf(p.pid)}.`))));
  });
  const lockBar = ended ? "" : el("div", { className: "an-pick" },
    t.listsLocked ? btn("Unlock lists", () => { t.listsLocked = false; commit("Lists unlocked. Players can change them again."); }, started) : btn("Lock lists", () => lockLists(t), !t.players.length),
    el("span", { className: "meta", textContent: t.listsLocked ? (started ? "Lists are locked for the tournament." : "Lists are locked and cannot be changed by players.") : "Both lists of every player must be valid and built for the tournament's points. Locking stops players changing them. Opponents see each other's lists once matched." }));
  const teamsPanel = !isTeam(t) ? "" : el("section", { className: "an-panel" }, el("h2", { textContent: `Teams (${t.teams.length})` }),
    t.teams.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
      el("thead", {}, el("tr", {}, ...["Team", "Captain", "Members", "Status", ""].map(h => el("th", { textContent: h })))),
      el("tbody", {}, ...t.teams.map(x => {
        const mem = teamMembers(t, x.id), ready = mem.filter(m => m.status === "pending" && m.teamOk).length, inN = mem.filter(m => m.status === "approved").length;
        return el("tr", {}, el("td", { textContent: x.name }), el("td", { textContent: nameOf(x.captain) }),
          el("td", { textContent: mem.map(m => nameOf(m.pid) + (m.status === "approved" ? "" : m.teamOk ? " (waiting)" : " (not accepted)")).join(", ") }),
          el("td", { textContent: `${inN}/${t.teamSize} approved${mem.length < t.teamSize ? " - team is short" : ""}` }),
          el("td", { className: "tn-actions" }, btn("Approve team", () => approveTeam(t, x), !ready || t.listsLocked),
            started ? "" : sure(`dis:${x.id}`, "Disband", () => disband(t, x))));
      }))))
      : el("p", { className: "meta", textContent: "No teams have entered yet. Captains enter their squads from the tournament page; the teammates then ask to join and the captain accepts them." }),
    el("p", { className: "meta", textContent: "A short team is allowed: the empty seats are forfeit wins for the other team and are not counted against any player." }));
  return [renderEntry(t), teamsPanel, renderReplace(t),
    waiting.length || declined.length ? el("section", { className: "an-panel" }, el("h2", { textContent: `Requests to join (${waiting.length} waiting)` }),
      el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
        el("thead", {}, el("tr", {}, ...[...(isTeam(t) ? ["Team"] : []), "Player", "Club", "Faction", "Commander", "Points", "Lists", ""].map(h => el("th", { textContent: h })))), el("tbody", {}, ...reqRows))),
      full ? el("p", { className: "meta", textContent: "The player limit is reached. Raise it in Details to approve more." }) : "") : "",
    el("section", { className: "an-panel" }, el("h2", { textContent: `Players (${active(t).length} playing${t.maxPlayers ? `, limit ${t.maxPlayers}` : ""})` }), lockBar,
      t.players.length ? el("div", { className: "table-wrap" }, el("table", { className: "an-table tn" },
        el("thead", {}, el("tr", {}, ...[...(isTeam(t) ? ["Team"] : []), "Player", "Club", "Faction", "Commander", "Points", "Lists", ""].map(h => el("th", { textContent: h })))), el("tbody", {}, ...rows)))
        : el("p", { className: "meta", textContent: "Nobody is approved yet. Players find this tournament in the directory (or through its link) and ask to join." }))];
}

// ---- organiser: details -----------------------------------------------------

function renderDetails(t) {
  const link = `${location.origin}${location.pathname}?t=${t.id}`, set = (key, v, msg) => { t[key] = v; commit(msg); };
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Details" }), ratedNote(t),
    el("div", { className: "an-pick" },
      field("Name", el("input", { type: "text", className: "paste", value: t.name, style: "flex:0 1 260px", onchange: e => { if (e.target.value.trim()) set("name", e.target.value.trim(), ""); else render(); } })),
      field("Date", el("input", { type: "date", value: t.date, onchange: e => set("date", e.target.value, "") })),
      field("Country", el("select", { onchange: e => { t.location = placeText({ ...t, country: e.target.value }); set("country", e.target.value, ""); } }, ...countryOptions(t.country, t.location && !t.country ? `Not set (was: ${t.location})` : "Not set"))),
      field("City", el("input", { type: "text", className: "paste", value: t.city ?? "", style: "flex:0 1 150px", onchange: e => { t.location = placeText({ ...t, city: e.target.value }); set("city", e.target.value.trim(), ""); } })),
      field("Venue", el("input", { type: "text", className: "paste", value: t.venue ?? "", style: "flex:0 1 200px", onchange: e => { t.location = placeText({ ...t, venue: e.target.value }); set("venue", e.target.value.trim(), ""); } })),
      field("Points", el("select", { disabled: t.listsLocked, onchange: e => set("points", +e.target.value, "") }, ...data.season.gameSize.map(n => opt(n, n, t.points === n))))),
    el("div", { className: "an-pick" }, el("textarea", { className: "paste", rows: 3, placeholder: "Description", style: "flex:1 1 420px", onchange: e => set("description", e.target.value, "") }, t.description)),
    ...gameModeFields(t, () => commit("")),
    el("h3", { textContent: "Registration" }),
    el("div", { className: "an-pick" },
      field("Registration open", el("input", { type: "checkbox", checked: t.registrationOpen, onchange: e => set("registrationOpen", e.target.checked, "") })),
      field("Player limit", el("input", { type: "number", min: 2, value: t.maxPlayers ?? "", placeholder: "none", style: "width:70px", onchange: e => set("maxPlayers", e.target.value ? Math.max(2, +e.target.value) : null, "") }))),
    el("div", { className: "an-pick" },
      el("span", { className: "meta", textContent: `Link to share: ${link}` }),
      btn("Copy link", async () => { try { await navigator.clipboard.writeText(link); ui.msg = "Link copied."; } catch { ui.msg = "Could not copy. Select the link and copy it by hand."; } render(); })));
}

// ---- one tournament: rules ------------------------------------------------

// the rule options, used both when creating a tournament and on its Rules tab; onChange redraws
function rulesFields(t, locked, onChange) {
  const r = t.rules, m = r.margins ?? (r.margins = { enabled: false, band: 2, marginalWin: 2, majorWin: 3 });
  const num = (obj, key, label, off = false) => field(label, el("input", { type: "number", min: 0, value: obj[key], style: "width:60px", disabled: locked || off, onchange: e => { obj[key] = Math.max(0, +e.target.value || 0); onChange(); } }));
  const tb = i => el("select", { disabled: locked, onchange: e => { const next = [...r.tiebreakers]; next[i] = e.target.value; r.tiebreakers = next.filter(Boolean).filter((k, j, a) => a.indexOf(k) === j); onChange(); } },
    ...(i ? [opt("", "(none)", !r.tiebreakers[i])] : []), ...Object.entries(TIEBREAKERS).map(([k, label]) => opt(k, label, r.tiebreakers[i] === k)));
  return [
    el("div", { className: "an-pick" },
      field(isTeam(t) ? "Team pairing" : "Pairing", el("select", { disabled: locked, onchange: e => { r.pairing = e.target.value; onChange(); } }, opt("swiss", "Swiss (by standings)", r.pairing === "swiss"), opt("random", "Random every round", r.pairing === "random"))),
      ...(isTeam(t) ? [field("Player pairing in a match-up", el("select", { disabled: locked, onchange: e => { r.seatPairing = e.target.value; onChange(); } },
        opt("swiss", "Swiss (by individual standing)", r.seatPairing !== "random"), opt("random", "Random", r.seatPairing === "random")))] : []),
      field("Avoid clubmates", el("select", { disabled: locked, onchange: e => { r.avoidClub = e.target.value === "round1"; onChange(); } },
        opt("round1", "Avoid clubmates in round 1 only", !!r.avoidClub), opt("off", "Off", !r.avoidClub))),
      field("Rounds", el("input", { type: "number", min: 1, max: 12, value: t.plannedRounds, style: "width:60px", onchange: e => { t.plannedRounds = Math.max(Math.max(1, t.rounds.length), Math.min(12, +e.target.value || 3)); onChange(); } }))),
    el("h3", { textContent: "Victories" }),
    el("div", { className: "an-pick" },
      field("Marginal and major victories", el("input", { type: "checkbox", checked: m.enabled, disabled: locked, onchange: e => { m.enabled = e.target.checked; onChange(); } })),
      m.enabled ? num(m, "band", "A win by this many VP or fewer is marginal") : ""),
    el("h3", { textContent: "Tournament points awarded" }),
    el("div", { className: "an-pick" },
      ...(m.enabled ? [num(m, "majorWin", "Pts per Major Win"), num(m, "marginalWin", "Pts per Marginal Win")] : [num(r, "win", "Pts per Win")]),
      num(r, "draw", "Pts per Draw"), num(r, "loss", "Pts per Loss")),
    el("div", { className: "an-pick" },
      field("Bonus points awarded", el("input", { type: "checkbox", checked: !!r.bonusPoints, onchange: e => { r.bonusPoints = e.target.checked; onChange(); } }))),
    el("p", { className: "meta", textContent: r.bonusPoints ? "Each player enters their own bonus points for a game when they submit the result. They are added to the player's tournament points, and the organiser can correct them." : "Switch this on if the tournament awards bonus points (for example for painting or sportsmanship). Players then enter their own." }),
    isTeam(t) ? el("p", { className: "meta", textContent: "In a team event the points above are for the team's match: more individual games won than lost is a team win, fewer is a loss, level is a draw (a drawn game is not a win). With marginal and major victories on, a major win is a clean sweep (every game won). Players' own games still count for their individual results and ratings." }) : "",
    el("h3", { textContent: "Tie-breakers" }),
    el("div", { className: "an-pick" }, field("1st", tb(0)), field("2nd", tb(1)), field("3rd", tb(2)), field("4th", tb(3)))];
}

function renderRules(t) {
  const locked = t.rounds.length > 0;
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Rules" }),
    el("p", { className: "meta", textContent: locked ? "The rules are fixed once the first round is drawn." : "Set these before drawing round one." }),
    ...rulesFields(t, locked, commit));
}
// ---- game modes: the organiser can say in advance which game mode each round uses (stored in rules.gameModes, round 1 first) ----
// The names are the game modes of the game. Any other text can be typed too. Later each entry can
// gain `summary` (an array of short lines), `image` (a picture such as the deployment map) or `pdf`, and the Current game page shows them.
// summaries are short paraphrases of the S06 rulebook (pages 27-35); the rulebook is the final word
const OBJ_RULES = "Claim a token by ending a move with your tray fully over it. You Control it until an enemy unit engaging yours has more remaining ranks. Solo units count their wounds as ranks.";
// full-screen view of a picture: tap anywhere, press Escape, or use the Close button to leave it
function enlargeImage(src, alt) {
  const close = () => { box.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = e => { if (e.key === "Escape") close(); };
  const box = el("div", { className: "lightbox", role: "dialog", "aria-label": alt, onclick: close },
    el("img", { src, alt }), el("button", { type: "button", className: "lightbox-close", textContent: "Close", onclick: close }),
    el("p", { className: "lightbox-hint", textContent: "Pinch to zoom in further. Tap anywhere to close." }));
  document.addEventListener("keydown", onKey);
  document.body.append(box);
}
const GAME_MODES = [
  { name: "A Game of Thrones", image: "images/game_modes/game_of_thrones.jpg", summary: ["Deployment: 10 inches from your table edge.", "Five Objective tokens: one in the centre and four 18 inches from the deployment edges and 6 inches from the flanks. Each token gets a random Objective card, which is its ability this game.", OBJ_RULES, "From round 2, score 1 VP for each Objective you Control at the end of each round."] },
  { name: "A Clash of Kings", image: "images/game_modes/clash_of_kings.jpg", summary: ["Deployment: 10 inches from your table edge.", "Three Objective tokens: the centre and one 6 inches from each flank edge.", "Commander cards: use Objective cards 6 to 10. After the First Player is chosen, starting with the other player, each player picks 2. When your Commander's unit activates, use one card's effect for that round (each card once per game).", OBJ_RULES, "From round 2, score 1 VP for each Objective you Control at the end of each round.", "Score 1 VP each time your Commander's unit destroys an enemy unit with an Ability or Attack, or 2 VP if it destroys the enemy Commander's unit."] },
  { name: "A Feast for Crows", image: "images/game_modes/feast_for_crows.jpg", summary: ["Deployment: 10 inches from your table edge.", "Two Objective tokens at Short Range from each flank edge along the centre line, each on its own Corpse Pile. Corpse Piles cannot be chosen as terrain. Each token gets a random Objective card.", "A unit holding a token can carry only 1; if it ends a move or action away from the token's Corpse Pile, it drops it and your opponent places it touching that pile.", "While fewer than 4 Corpse Piles are in play, each Infantry unit destroyed creates one (with a new token) within Long Range.", "A unit holding a token that fails a Panic Test or is destroyed loses it to an engaged enemy, or it is placed within 2 inches. Winning a melee against a holder with more remaining ranks takes the token.", "From round 2, score 1 VP for each Objective you Control at the end of each round."] },
  { name: "A Dance with Dragons", image: "images/game_modes/dance_with_dragons.jpg", summary: ["Deployment: 10 inches from your table edge.", "Three Objective tokens: the centre and one 6 inches from each flank edge, each with a random Objective card.", "A unit holding a token cannot March and has Speed 2. A unit can hold only 1 token.", "A unit holding a token that fails a Panic Test or is destroyed loses it to an engaged enemy, or it is placed within 2 inches. Winning a melee against a holder with more remaining ranks takes the token.", "From round 2, score 1 VP for each Objective you Control at the end of each round."] },
  { name: "The Winds of Winter", image: "images/game_modes/winds_of_winter.jpg", summary: ["Deployment: 10 inches from your table edge.", "Five Objective tokens: one in the centre and four 18 inches from the deployment edges and 6 inches from the flanks.", "Mission cards: each player takes a Mission Deck, copies of Missions 11 and 12, and 4 more chosen Missions (a hand of 6). From round 2 each player reveals 1 Mission at the start of each round, and both can score it. Revealed Missions are discarded at the round's end.", OBJ_RULES, "Objectives give no VP unless a Mission card says so."] },
  { name: "Honed and Ready", image: "images/game_modes/honed_and_ready.jpg", summary: ["Deployment: 10 inches from your table edge.", "Objective tokens and 2 Castle Walls are placed as on the rulebook map. Impassable terrain cannot be placed. Castle Walls are Impassable terrain.", "Each time VP are scored from the Objectives closest to the Castle Walls, the unit Controlling them suffers D3+2 Hits.", "When a friendly NCU Claims a zone you can instead make 1 unit Controlling a non-centre Objective suffer D3+2 Hits.", OBJ_RULES, "From round 2, score 1 VP for each Objective you Control at the end of each round."] },
  { name: "Fire and Blood", image: "images/game_modes/fire_and_blood.jpg", summary: ["Deployment: 18 inches from your table edge.", "Terrain can go anywhere at least 6 inches from table edges and other terrain.", "After deployment, starting with the First Player, players take turns marking enemy Combat Units until 2 on each side are Marked. The owner of a Marked unit picks one of Objective cards 6 to 10 for it, and it keeps that effect all game.", "When your Commander's unit activates, put 1 VP token on an enemy Combat Unit within Long Range.", "Score 1 VP when a friendly Marked unit destroys an enemy with an Attack or Ability, 2 VP when an enemy Marked unit is destroyed, and the VP tokens on any destroyed enemy unit."] },
  { name: "Here We Stand", image: "images/game_modes/here_we_stand.jpg", summary: ["Deployment: 18 inches from your table edge.", "Terrain can go anywhere at least 6 inches from table edges and other terrain.", "The battlefield is split into 4 equal quadrants. You Control a quadrant with at least 5 army points in it and more than your opponent. Your Commander adds 3 points.", "Instead of claiming a zone, an NCU may be placed in a quadrant and adds its army points there (1 NCU per quadrant per player).", "From round 2, score 1 VP for each Quadrant you Control at the end of each round."] },
  { name: "Dark Wings, Dark Words", image: "images/game_modes/dark_wings_dark_words.jpg", summary: ["Deployment: 10 inches from your table edge.", "Three Objective tokens: the centre and one 6 inches from each flank edge.", "Missions: use the Mission Deck without Missions 10 to 12. Reveal 2 Active and 2 Reserve Missions before deployment. From round 3 the Reserve Missions replace the Active ones and 2 new Reserves are drawn. Both players can score Active Missions.", "A friendly NCU Claiming a zone, or your Commander giving up their action, lets you swap an Active Mission for a Reserve one, or redraw a Reserve one.", OBJ_RULES, "From round 2, score 1 VP for each Objective you Control at the end of each round."] },
  { name: "Banners & Butchery", image: "images/game_modes/banners_and_butchery.jpg", summary: ["Deployment: 24 inches from your table edge.", "Four Objective tokens, 12 inches from the deployment edges and 12 inches from the flanks. Tokens in a deployment zone belong to that zone's owner. Terrain can go at least 6 inches from table edges and other terrain, and Impassable terrain is not used. No unit deploys within 1 inch of an enemy.", "From round 2, a unit Controlling an enemy token can destroy it with an Attack action. Its owner then places a new token in their deployment zone, at least 6 inches from other tokens and table edges.", "Score 3 VP for each enemy Objective token a friendly unit destroys (1 VP if your Commander's unit does), and 1 VP each time your Commander's unit destroys an enemy unit with an Ability or Attack.", "The Victory Through Combat rule is not used."] },
];
const modeOf = (t, n) => (t.rules?.gameModes?.[n - 1] ?? "").trim();
const roundTitle = (t, r) => `Round ${r.n}${modeOf(t, r.n) ? ` - ${modeOf(t, r.n)}` : ""}${r.done ? "" : " (in progress)"}`;
const otherModes = new WeakMap();   // rules object -> rounds where "Other..." is chosen
function gameModeFields(t, onChange) {
  const n = Math.max(1, t.plannedRounds || 1);
  const set = (i, v) => { const a = Array.from({ length: Math.max(n, t.rules.gameModes?.length ?? 0) }, (_, k) => t.rules.gameModes?.[k] ?? ""); a[i] = v.trim(); while (a.length && !a.at(-1)) a.pop(); t.rules.gameModes = a; onChange(); };
  // each round: a drop-down of the game modes plus "Other...", which reveals a box for a custom scenario
  const others = otherModes.get(t.rules) ?? otherModes.set(t.rules, new Set()).get(t.rules);
  const input = i => {
    const v = t.rules.gameModes?.[i] ?? "", custom = others.has(i) || (v && !GAME_MODES.some(m => m.name === v));
    const pick = el("select", { onchange: e => {
      if (e.target.value === "\u0000other") { others.add(i); onChange(); return; }
      others.delete(i); set(i, e.target.value); } },
      opt("", "Not set", !v && !custom), ...GAME_MODES.map(m => opt(m.name, m.name, !custom && v === m.name)), opt("\u0000other", "Other...", custom));
    return el("span", { className: "an-pick" }, pick, custom ? el("input", { type: "text", className: "paste", id: `gm-${i}`, value: GAME_MODES.some(m => m.name === v) ? "" : v, placeholder: "Custom game mode or scenario", maxLength: 80, style: "flex:0 1 240px", onchange: e => set(i, e.target.value) }) : "");
  };
  return [el("h3", { textContent: "Game modes" }),
    el("p", { className: "meta", textContent: "Optional. Tell players in advance which game mode each round will use. Choose \"Other...\" for a custom scenario. You can change these at any time." }),
    el("div", { className: "an-pick" }, ...Array.from({ length: n }, (_, i) => field(`Round ${i + 1}`, input(i))))];
}
const gameModesPanel = t => {
  const rows = Array.from({ length: t.plannedRounds }, (_, i) => [i + 1, modeOf(t, i + 1)]).filter(([, m]) => m);
  return rows.length ? el("section", { className: "an-panel" }, el("h2", { textContent: "Game modes" }),
    el("ul", { className: "meta" }, ...rows.map(([n, m]) => el("li", { textContent: `Round ${n}: ${m}` })))) : "";
};
// bonus points are used when the organiser switched them on in the set-up (or, for older tournaments, when a game already has some)
const bonusOn = t => !!t.rules?.bonusPoints || t.rounds.some(r => r.tables.some(g => g.bonusA || g.bonusB));
const defaultRules = () => ({ pairing: "swiss", avoidClub: true, bonusPoints: false, win: 3, draw: 1, loss: 0, tiebreakers: ["sos", "vpDiff", "vp", "destroyedDiff"], margins: { enabled: true, band: 2, marginalWin: 2, majorWin: 3 } });

// ---- one tournament: rounds -----------------------------------------------

function startTournament(t) {
  const act = active(t);
  if (isTeam(t) && new Set(act.map(p => p.teamId)).size < 2) { ui.msg = "At least two teams are needed."; return render(); }
  if (!isTeam(t) && act.length < 2) { ui.msg = "At least two players are needed."; return render(); }
  if (!t.listsLocked) { ui.msg = "Lock the army lists first (Players tab)."; return render(); }
  t.status = "running"; ui.sub = "rounds";
  drawNext(t);
}
// a team round: { matches, tables }; `prior` is the tournament as it stood before the round
const teamOpts = t => ({ ...ctx(t), newId, clubOfTeam: id => clubOf(teamById(t, id)?.captain) });
function drawTeams(t, prior) {
  const r = drawTeamRound(prior, Date.now(), teamOpts(prior));
  return { ...r, warnings: teamRoundWarnings(prior, r.matches) };
}
function drawNext(t) {
  if (!t.listsLocked) { ui.msg = "Lock the army lists first (Players tab)."; return render(); }
  if (isTeam(t)) {
    const r = drawTeams(t, t);
    t.rounds.push({ n: t.rounds.length + 1, done: false, matches: r.matches, tables: r.tables });
    ui.drawWarnings = r.warnings; commit(`Round ${t.rounds.length} drawn.`); return;
  }
  const tables = drawRound(t, clubOf, Date.now(), ctx(t));
  t.rounds.push({ n: t.rounds.length + 1, done: false, tables });
  ui.drawWarnings = roundWarnings({ ...t, rounds: t.rounds.slice(0, -1) }, tables, clubOf);
  commit(`Round ${t.rounds.length} drawn.`);
}
function redraw(t) {
  const round = t.rounds.at(-1);
  if (isTeam(t)) {
    const r = drawTeams(t, { ...t, rounds: t.rounds.slice(0, -1) });
    round.matches = r.matches; round.tables = r.tables; ui.drawWarnings = r.warnings; commit(`Redrew round ${round.n}.`); return;
  }
  round.tables = drawRound({ ...t, rounds: t.rounds.slice(0, -1) }, clubOf, Date.now(), ctx(t));
  ui.drawWarnings = roundWarnings({ ...t, rounds: t.rounds.slice(0, -1) }, round.tables, clubOf);
  commit(`Redrew round ${round.n}.`);
}
// put a player in a seat; whoever held that seat swaps places with them
function setSeat(round, table, side, pid) {
  const other = side === "a" ? "b" : "a";
  const old = table[side];
  const reset = g => { g.killedByA = []; g.killedByB = []; g.modA = g.modB = 0; g.result = null; g.manual = false; g.submittedBy = null; g.confirmed = false; g.lockedA = g.lockedB = false; g.pickA = g.pickB = null; };   // a new opponent means the old game record no longer applies
  if (pid === table[other]) { table[other] = old; table[side] = pid; reset(table); return; }
  for (const g of round.tables) for (const s of ["a", "b"]) if (g !== table || s !== side) if (g[s] === pid) { g[s] = old; reset(g); }
  table[side] = pid; reset(table);
}
// team events: a seat can be left empty (the other team's player wins it by forfeit; nobody is charged with a loss)
function emptySeat(round, g, side) {
  if (g.b === null) { round.tables = round.tables.filter(x => x !== g); return; }   // both seats empty: the table goes
  const opp = (round.matches ?? []).find(m => m.mid === g.mid);
  if (side === "a") { g.a = g.b; g.team = opp ? (g.team === opp.a ? opp.b : opp.a) : g.team; }
  g.b = null; g.killedByA = []; g.killedByB = []; g.modA = g.modB = 0; g.manual = false; g.vpA = g.vpB = null; g.submittedBy = null; g.confirmed = false; g.result = "a";
}
function setTeamSeat(round, g, side, value) {
  if (value === "") emptySeat(round, g, side);
  else if (g[side] !== value) {
    const old = g[side], wipe = x => { x.killedByA = []; x.killedByB = []; x.modA = x.modB = 0; x.result = null; x.manual = false; x.vpA = x.vpB = null; x.submittedBy = null; x.confirmed = false; };
    let where = null;
    for (const x of round.tables) for (const sd of ["a", "b"]) if ((x !== g || sd !== side) && x[sd] === value) where = [x, sd];
    if (where && old !== null) { where[0][where[1]] = old; wipe(where[0]); }
    else if (where) emptySeat(round, where[0], where[1]);
    g[side] = value; wipe(g);
  }
  for (const x of round.tables) if (x.b === null) x.result = "a";   // a forfeit seat is always a win for the player present
}
// The result follows the game record unless the organiser has picked one by hand (table.manual).
function autoResult(t, g) {
  if (g.b !== null && !g.manual) g.result = decideResult(g, ctx(t)).result;
}
const settle = g => { if (g.submittedBy && !g.confirmed) g.confirmed = true; };   // an organiser edit settles a game that was waiting for confirmation
function setResult(t, g, value) {
  settle(g);
  if (value === "auto") { g.manual = false; autoResult(t, g); }
  else { g.manual = true; g.result = value || null; }
}
function setNum(t, table, key, raw) {
  settle(table);
  table[key] = raw === "" ? null : Math.max(0, Math.round(+raw));
  if (key === "vpA" || key === "vpB") autoResult(t, table);
  commitLater(table);
}
// ---- lock-in: each player secretly picks one of their two lists for a game ----
// The choice is sent straight to the database, which hides it from the opponent (and everybody else) until both have locked in.
async function lockIn(t, g, slot) {
  if (!g.gid) { ui.msg = "The draw is still being saved. Try again in a moment."; return render(); }
  try {
    await cloud.lockIn(g.gid, t.id, slot);
    if (g.a === myId()) { g.lockedA = true; g.pickA = slot; } else { g.lockedB = true; g.pickB = slot; }
    ui.msg = `Locked in list ${slot}.`;
  } catch (err) { ui.msg = `Could not lock in: ${problem(err)}`; }
  render();
}
// organiser: lock in a list for a player who cannot (the same rules as their own lock-in)
async function lockFor(t, g, pid, slot) {
  try {
    await cloud.organiserLockIn(g.gid, pid, slot);
    if (g.a === pid) g.lockedA = true; else g.lockedB = true;
    ui.msg = `Locked in list ${slot} for ${nameOf(pid)}.`;
    await refresh();
  } catch (err) { ui.msg = `Could not lock in for them: ${problem(err)}`; }
  render();
}
// organiser: clear both lock-ins of a table (a mistake, or the wrong list)
async function clearLocks(t, g) {
  try { await cloud.clearLockIn(g.gid); g.lockedA = g.lockedB = false; g.pickA = g.pickB = null; ui.msg = "The lists on that table have been unlocked. Both players lock in again."; }
  catch (err) { ui.msg = `Could not clear them: ${problem(err)}`; }
  render();
}
// a reminder for a player whose game in the open round still needs their lock-in
function myLockInDue(t) {
  const g = myOpenGame(t), me = myId();
  return g && (g.a === me ? !g.lockedA : !g.lockedB) ? g : null;
}
// has anything been entered for this game's result? (once it has, the lock-ins can no longer be cleared until the organiser rejects the results)
const hasResults = g => g.b !== null && !!(g.submittedBy || g.confirmed || g.result || g.vpA != null || g.vpB != null || g.killedByA?.length || g.killedByB?.length || g.modA || g.modB || g.bonusA || g.bonusB);
// the organiser throws the results of a game away, so the players can enter them again (and the lock-ins can be cleared if need be)
function rejectResults(t, g) {
  g.vpA = g.vpB = null; g.bonusA = g.bonusB = 0; g.killedByA = []; g.killedByB = []; g.modA = g.modB = 0; g.result = null; g.manual = false; g.submittedBy = null; g.confirmed = false;
  commit("The results of that game were rejected. The players can enter them again.", g);
}
// the state of a game's result, shown under the game: submitted by one player, then confirmed by the other
const resultStatus = g => (g.b === null ? "" : g.confirmed ? el("span", { className: "result-badge ok", textContent: "Results confirmed" })
  : g.submittedBy ? el("span", { className: "result-badge waiting", textContent: `Results submitted by ${nameOf(g.submittedBy)}, waiting for confirmation` }) : "");
// shown to the player who has a result to confirm
function confirmReminder(t) {
  const g = myOpenGame(t), me = myId();
  if (!g || !bothLocked(g) || g.confirmed || !g.submittedBy || g.submittedBy === me) return "";
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Confirm your result" }),
    el("p", { textContent: `${nameOf(g.submittedBy)} has submitted the result of your game. Please check it and confirm it, or send it back if it is wrong.` }),
    btn("Go to my game", () => { ui.sub = "game"; render(); }));
}
function lockInReminder(t) {
  const g = myLockInDue(t);
  if (!g) return "";
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Lock in your list" }),
    el("p", { textContent: `Round ${t.rounds.at(-1).n}, table ${g.id}: you play ${nameOf(g.a === myId() ? g.b : g.a)}. Choose which of your two lists you are using before you play. Your choice stays secret until both of you have locked in.` }),
    btn("Go to my game", () => { ui.sub = "game"; render(); }));
}

// ---- current game: what a player sees at their own table during an open round -----------------------------------------
// the game a player is sitting at in the open round (null with no open round, a bye, or no seat)
function myOpenGame(t) {
  const last = t.rounds.at(-1), me = myId();
  if (!me || t.status !== "running" || !last || last.done) return null;
  return last.tables.find(g => g.b !== null && (g.a === me || g.b === me)) ?? null;
}
function renderCurrentGame(t) {
  const last = t.rounds.at(-1), g = myOpenGame(t), me = myId();
  if (!g) {
    const bye = last && !last.done && last.tables.some(x => x.b === null && x.a === me);
    return el("section", { className: "an-panel" }, el("h2", { textContent: "Current game" }),
      el("p", { className: "meta", textContent: bye ? "You have a bye this round, which counts as a win. Nothing to play." : "You have no game in play right now. This page opens when a round starts." }));
  }
  const side = g.a === me ? "a" : "b", opp = side === "a" ? g.b : g.a, who = pid => t.players.find(p => p.pid === pid);
  const mineLocked = side === "a" ? g.lockedA : g.lockedB, theirsLocked = side === "a" ? g.lockedB : g.lockedA, both = bothLocked(g);
  const myPick = (side === "a" ? g.pickA : g.pickB) ?? 1, theirPick = (side === "a" ? g.pickB : g.pickA) ?? 1;
  const [m1, m2] = entryCodes(who(me)), [o1, o2] = entryCodes(who(opp));
  const status = both ? "Both of you have locked in. Good luck!"
    : mineLocked ? `You locked in list ${myPick}. Waiting for ${nameOf(opp)} to lock in; you will both see the chosen lists then.`
    : `Choose which of your lists you are playing. It is final, and secret until ${nameOf(opp)} has locked in too${theirsLocked ? " (they already have)" : ""}.`;
  const head = el("section", { className: "an-panel game-head" }, el("h2", { textContent: `Round ${last.n}, table ${g.id}` }),
    el("p", {}, el("b", { textContent: "You" }), " v ", el("b", { textContent: matchOf(opp) }), who(opp)?.club ? ` (${who(opp).club})` : ""),
    el("p", { className: both ? "ok" : "meta", textContent: status }));
  const column = (title, ...nodes) => el("div", { className: "game-col" }, el("h3", { textContent: title }), ...nodes);
  const notShown = el("p", { className: "meta", textContent: "Not shown." });
  // choosing: one drop-down per side above the lists. Your own shows the name you saved the list under, to help you tell them apart;
  // that name is never shown to your opponent or during the game itself
  const gk = g.gid ?? g.id;
  const picker = (codes, who, named) => {
    const avail = codes.map((c, i) => [c, i + 1]).filter(([c]) => c);
    if (!avail.length) return { node: notShown, code: null, n: 1 };
    const n = avail.some(([, k]) => k === ui.gamePick?.[`${gk}:${who}`]) ? ui.gamePick[`${gk}:${who}`] : avail[0][1];
    const label = ([c, k]) => `List ${k}: ${named && listInfo(c).name ? listInfo(c).name : listTitle(c, k)} (${listInfo(c).points} points / ${activations(listInfo(c).list)} activations)`;
    const node = avail.length > 1
      ? el("select", { className: "list-pick", id: `gp-${who}`, onchange: e => { (ui.gamePick ??= {})[`${gk}:${who}`] = +e.target.value; render(); } }, ...avail.map(x => opt(x[1], label(x), x[1] === n)))
      : el("p", { className: "meta", textContent: label(avail[0]) });
    return { node, code: avail.find(([, k]) => k === n)[0], n };
  };
  const faction = c => (c ? ` · ${listInfo(c).faction}` : "");
  let lists;
  if (both) {
    const mc = listCodeOf(who(me), myPick), oc = listCodeOf(who(opp), theirPick);
    lists = el("div", { className: "game-grid" }, column("Your list", mc ? listView(mc, myPick, { compact: true }) : notShown),
      column(`${nameOf(opp)}'s list`, oc ? listView(oc, theirPick, { compact: true }) : notShown));
  } else {
    const theirs = picker([o1, o2 && o2 !== o1 ? o2 : null], "theirs", false);
    const theirCol = column(`${nameOf(opp)}'s lists${faction(o1)}`, theirs.node, ...(theirs.code ? [listView(theirs.code, theirs.n, { compact: true })] : []));
    if (mineLocked) {
      const mc = listCodeOf(who(me), myPick);
      lists = el("div", { className: "game-grid" }, column(`Your list (locked in: list ${myPick})`, mc ? listView(mc, myPick, { compact: true }) : notShown), theirCol);
    } else {
      const mine = picker([m1, m2 && m2 !== m1 ? m2 : null], "mine", true);
      lists = el("div", { className: "game-grid" },
        column(`Your lists${faction(m1)}`, mine.node, ...(mine.code ? [sure(`lock:${gk}:${mine.n}`, m2 && m2 !== m1 ? `Lock in list ${mine.n}` : "Lock in my list", () => lockIn(t, g, mine.n), "row-btn lock-btn"), listView(mine.code, mine.n, { compact: true })] : [])),
        theirCol);
    }
  }
  const parts = [head, lists];

  // the game mode chosen by the organiser for this round
  const mode = modeOf(t, last.n), info = GAME_MODES.find(m => m.name === mode);
  if (mode) {
    parts.push(el("section", { className: "an-panel game-mode" }, el("h2", { textContent: `Game mode: ${mode}` }),
      el("div", { className: "game-mode-body" },
        info?.image ? el("button", { type: "button", className: "game-mode-zoom", title: "Tap to enlarge", "aria-label": `Enlarge the ${mode} set-up`, onclick: () => enlargeImage(info.image, `${mode} set-up`) },
          el("img", { src: info.image, alt: `${mode} set-up`, className: "game-mode-img" }), el("span", { className: "zoom-hint", textContent: "Tap to enlarge" })) : "",
        el("div", {}, ...(info?.summary?.length ? [el("ul", {}, ...info.summary.map(x => el("li", { textContent: x })))]
          : [el("p", { className: "meta", textContent: info ? "A summary of this game mode has not been added yet. Check the rulebook." : "A custom game mode chosen by the organiser. Ask them for its rules." })]),
          ...(info?.pdf ? [el("a", { className: "row-btn", href: info.pdf, target: "_blank", rel: "noopener", textContent: "Open the rules (PDF)" })] : [])))));
  }

  // results: victory points, then the units destroyed. Both players can report; the organiser can correct anything.
  const mk = side === "a" ? ["vpA", "bonusA"] : ["vpB", "bonusB"], tk = side === "a" ? ["vpB", "bonusB"] : ["vpA", "bonusA"];
  const useBonus = bonusOn(t), toN = v => (v === "" || v == null || Number.isNaN(+v) ? null : Math.max(0, Math.round(+v)));
  // one player submits the result, the other confirms it; after that only the organiser can change it
  //   open: nothing submitted yet | waiting: you submitted, your opponent has to confirm | confirm: your opponent submitted, you confirm | done: confirmed
  const stage = g.confirmed ? "done" : g.submittedBy ? (g.submittedBy === me ? "waiting" : "confirm") : "open";
  // what the player has typed is held here until they press a button; untouched fields follow the saved game
  const dk = g.gid ?? `${last.n}-${g.id}`, prev = ui.draft?.key === dk ? ui.draft : null;
  ui.draft = stage === "open" && prev?.dirty ? prev : { key: dk, dirty: false, mine: g[mk[0]] ?? "", theirs: g[tk[0]] ?? "", bonus: prev?.bonusDirty ? prev.bonus : (g[mk[1]] ?? 0), bonusDirty: !!prev?.bonusDirty };
  const draft = ui.draft;
  const box = (label, node) => el("div", { className: "game-box" }, el("span", { className: "meta", textContent: label }), node);
  const field2 = (key, id, editable) => el("input", { type: "number", min: 0, id, value: draft[key], disabled: !both || !editable, style: "width:80px",
    oninput: e => { draft[key] = e.target.value; if (key === "bonus") draft.bonusDirty = true; draft.dirty = true; const sb = document.getElementById("g-submit"); if (sb) sb.disabled = !canSubmit(); } });
  const resultText = !g.result ? (both ? "Not decided yet. Enter the victory points and submit, or tick off destroyed units." : "")
    : (g.result === "draw" ? "Draw" : g.result === side ? "You win" : `${nameOf(opp)} wins`) + resultTier(t, g);
  const send = msg => { draft.dirty = false; draft.bonusDirty = false; commit(msg, g); };
  const submit = () => {
    g[mk[0]] = toN(draft.mine); g[tk[0]] = toN(draft.theirs);
    if (useBonus) g[mk[1]] = toN(draft.bonus) ?? 0;
    autoResult(t, g); g.submittedBy = me; g.confirmed = false;
    send(`Results submitted. ${nameOf(opp)} now has to confirm them.`);
  };
  const confirmIt = () => { if (useBonus) g[mk[1]] = toN(draft.bonus) ?? 0; g.confirmed = true; send("Results confirmed. They are now official, and only the organiser can change them."); };
  const sendBack = () => { g.submittedBy = null; g.confirmed = false; send(`Sent back. ${nameOf(g.a === me ? g.b : g.a)} can submit the results again.`); };
  const canSubmit = () => both && ((toN(draft.mine) != null && toN(draft.theirs) != null) || !!g.result);
  const score = `${g[mk[0]] ?? "-"} to ${g[tk[0]] ?? "-"}${useBonus ? `, bonus ${g[mk[1]] ?? 0} and ${g[tk[1]] ?? 0}` : ""}`;
  const buttons = stage === "open" ? [el("button", { className: "row-btn submit-btn", id: "g-submit", disabled: !canSubmit(), textContent: "Submit results", onclick: submit })]
    : stage === "confirm" ? [el("button", { className: "row-btn submit-btn", id: "g-confirm", textContent: "Confirm results", onclick: confirmIt }), sure(`back:${dk}`, "Reject Submitted Results", sendBack)] : [];
  const note = stage === "open" ? "Once you submit results, your opponent will then be asked to confirm them."
    : stage === "confirm" ? `${nameOf(opp)} has entered the results above. Please confirm to lock in the results.`
    : stage === "waiting" ? `Submitted (${score}). Waiting for ${nameOf(opp)} to confirm them. The organiser can correct them if needed.`
    : `Results confirmed (${score}). Only the organiser can change them now.`;
  parts.push(el("section", { className: "an-panel game-results" + (stage === "confirm" ? " confirming" : "") }, el("h2", { textContent: stage === "confirm" ? "Confirm the results" : "Result" }),
    both ? "" : el("p", { className: "meta", textContent: "You can enter the result once both of you have locked in a list." }),
    el("div", { className: "game-boxes" },
      box("Your victory points", field2("mine", "g-vp-mine", stage === "open")), box(`${nameOf(opp)}'s victory points`, field2("theirs", "g-vp-theirs", stage === "open")),
      box("Result", el("b", { textContent: resultText || "-" })),
      ...(useBonus ? [box("Your bonus points", field2("bonus", "g-bonus-mine", stage === "open" || stage === "confirm")), box(`${nameOf(opp)}'s bonus points`, el("span", { textContent: g[tk[1]] ?? 0 }))] : [])),
    both ? el("div", { className: "kill-pair" }, killList(t, g, side, stage === "open"), killList(t, g, side === "a" ? "b" : "a", stage === "open")) : "",
    buttons.length ? el("div", { className: "submit-row" }, ...buttons) : "",
    el("p", { className: stage === "done" ? "ok" : stage === "confirm" ? "confirm-note" : "meta", textContent: note }),
    el("p", { id: "game-save-error", className: "save-error", hidden: !saveErrorText(), textContent: saveErrorText() })));
  parts.push(el("p", {}, btn("See all the match-ups", () => { ui.sub = "rounds"; render(); })));
  return parts;
}
// the Rounds page headline for a player: their own game first
function ownGameCard(t) {
  const g = myOpenGame(t), me = myId();
  if (!g) return "";
  const opp = g.a === me ? g.b : g.a, last = t.rounds.at(-1), mode = modeOf(t, last.n);
  return el("div", { className: "game-card" }, el("h3", { textContent: "Your game" }),
    el("p", { textContent: `Round ${last.n}, table ${g.id}: you v ${matchOf(opp)}${mode ? ` (${mode})` : ""}` }),
    el("p", { className: "meta", textContent: bothLocked(g) ? (g.confirmed ? "Result confirmed." : g.submittedBy ? (g.submittedBy === me ? "Waiting for your opponent to confirm the result." : "Your opponent has submitted the result. Please confirm it.") : g.result ? "Played." : "Both lists are locked in.") : (g.a === me ? g.lockedA : g.lockedB) ? "You have locked in. Waiting for your opponent." : "You still need to lock in a list." }),
    btn("Open my current game", () => { ui.sub = "game"; render(); }));
}

// ---- units destroyed: a checklist of the enemy army's units, crossed off as they die ----
// g[key] lists the destroyed units as positions in the enemy list
function toggleKill(t, g, key, i) {
  if (isOrganiser(t)) settle(g);
  const now = new Set(g[key] ?? []);
  if (now.has(i)) now.delete(i); else now.add(i);
  g[key] = [...now].sort((a, b) => a - b);
  autoResult(t, g);
  commit(ui.msg, g);
}
const modKeyOf = side => side === "a" ? "modA" : "modB";
// the modifier counts for the exceptions the ticks cannot show (resurrected units, destroyed or exchanged attachments, ...)
function setKillMod(t, g, side, value) {
  if (isOrganiser(t)) settle(g);
  g[modKeyOf(side)] = Number.isFinite(value) ? Math.trunc(value) : 0;
  autoResult(t, g);
  commit(ui.msg, g);
}
const killedPoints = (t, g, side) => {   // points of the enemy army that `side` has destroyed in this game
  const opp = side === "a" ? g.b : g.a, pts = rowPointsOf(t, opp, g);
  const ticked = (g[side === "a" ? "killedByA" : "killedByB"] ?? []).reduce((n, i) => n + (pts[i] ?? 0), 0);   // a unit counts with its attachments
  return Math.max(0, ticked + (Number(g[modKeyOf(side)]) || 0));
};
function killList(t, g, side, editable) {
  const opp = side === "a" ? g.b : g.a, key = side === "a" ? "killedByA" : "killedByB";
  const info = infoFor(t, opp, g);
  const head = el("h4", { textContent: `${nameOf(side === "a" ? g.a : g.b)} destroyed ${killedPoints(t, g, side)} points of ${nameOf(opp)}'s army` });
  if (!info) return el("div", { className: "kill-box" }, head, el("p", { className: "meta", textContent: "This player has no list on file." }));
  const dead = new Set(g[key] ?? []);
  const tiles = info.rows.map((row, i) => {
    if (!row) return null;
    const shown = row.withAttachments, isDead = dead.has(i);
    const tile = el("button", { className: "kill-tile" + (isDead ? " dead" : ""), disabled: !editable, onclick: () => toggleKill(t, g, key, i),
      title: [row.unit.name, ...row.attachments].join(" + ") + ` (${shown} points)` });
    const img = el("img", { src: `images/units/${row.unit.id}.jpg`, alt: "" });
    img.onerror = () => { img.remove(); tile.classList.add("noart"); };
    tile.append(img, el("span", { className: "kill-name", textContent: row.unit.name }), el("span", { className: "kill-pts", textContent: `${shown} pts` }));
    return tile;
  }).filter(Boolean);
  const mod = Number(g[modKeyOf(side)]) || 0;
  const input = el("input", { type: "number", step: "1", inputMode: "numeric", className: "kill-mod-input", value: mod, disabled: !editable, "aria-label": "Points modifier",
    onchange: e => setKillMod(t, g, side, parseInt(e.target.value, 10)) });
  const modBox = el("div", { className: "kill-mod" },
    el("strong", { textContent: "Modifier" }),
    el("div", { className: "kill-mod-row" },
      el("button", { type: "button", textContent: "−", title: "Take 1 point off", disabled: !editable, onclick: () => setKillMod(t, g, side, mod - 1) }),
      input,
      el("button", { type: "button", textContent: "+", title: "Add 1 point", disabled: !editable, onclick: () => setKillMod(t, g, side, mod + 1) })),
    el("p", { className: "meta", textContent: "For exceptions: Resurrected units, destroyed attachments, exchanged attachments and so on. Add or remove destroyed points (e.g. if a unit was destroyed and then resurrected it needs to count for points on the table but also points destroyed)." }));
  const hint = editable ? el("p", { className: "meta kill-hint", textContent: "Tap a unit to mark it as destroyed. Units count their attachments." }) : "";
  return el("div", { className: "kill-box" }, head, hint, el("div", { className: "kill-body" }, el("div", { className: "kill-grid" }, ...tiles), modBox));
}

// "(major win, victory points)": how a decided game was won
const RESULT_BASIS = { wipeout: "army wiped out", vp: "victory points", table: "points on the table", tied: "level on points on the table" };
function resultTier(t, g) {
  const tier = winTier(g, t.rules, ctx(t)), basis = g.manual || !g.result ? "" : RESULT_BASIS[decideResult(g, ctx(t)).basis] ?? "";
  return [tier, basis].filter(Boolean).length ? ` (${[tier, basis].filter(Boolean).join(", ")})` : "";
}
function renderRound(t, round, opts = {}) {   // opts.watch: the view of a player or visitor, where the open round shows only the match-ups
  const org = isOrganiser(t), open = !round.done && t.status === "running";
  const editable = org && open;   // the organiser changes anything
  const reports = g => !opts.watch && !org && open && !!myId() && (g.a === myId() || g.b === myId());   // a player reports victory points and destroyed units of their own game
  const canScore = g => editable || reports(g);
  const scoreable = g => canScore(g) && bothLocked(g);   // victory points and destroyed units wait for both lock-ins
  const players = t.players.map(p => p.pid);
  const oppTeamOf = g => { const m = (round.matches ?? []).find(x => x.mid === g.mid); return m ? (g.team === m.a ? m.b : m.a) : null; };
  // players cannot be swapped on a table once anybody has locked in a list or a result exists: unlock the lists (or reject the results) first
  const seatsLocked = g => !!(g.lockedA || g.lockedB || hasResults(g));
  const SEAT_LOCKED = "Unlock the lists on this table (and reject any results) before changing the players.";
  const teamSeat = (g, side) => {   // team events: a seat holds a member of that side's team, or is left empty (forfeit)
    const team = side === "a" ? g.team : oppTeamOf(g), mem = t.players.filter(p => p.teamId === team);
    return editable ? el("select", { id: `seat-${round.n}-${g.id}-${side}`, disabled: seatsLocked(g), title: seatsLocked(g) ? SEAT_LOCKED : "", onchange: e => { setTeamSeat(round, g, side, e.target.value); commit(); } },
      opt("", "- empty (forfeit) -", g[side] === null), ...mem.map(p => opt(p.pid, matchOf(p.pid) + (p.dropped ? " (dropped)" : ""), g[side] === p.pid)))
      : el("span", { textContent: g[side] === null ? "(empty)" : matchOf(g[side]) });
  };
  const seat = (g, side) => isTeam(t) ? teamSeat(g, side) : editable ? el("select", { id: `seat-${round.n}-${g.id}-${side}`, disabled: seatsLocked(g), title: seatsLocked(g) ? SEAT_LOCKED : "", onchange: e => { setSeat(round, g, side, e.target.value); commit(); } },
    ...players.map(pid => opt(pid, matchOf(pid) + (t.players.find(p => p.pid === pid).dropped ? " (dropped)" : ""), g[side] === pid))) : el("span", { textContent: matchOf(g[side]) });
  const numField = (g, key) => (key.startsWith("vp") ? scoreable(g) : editable) ? el("input", { type: "number", min: 0, id: `${key}-${round.n}-${g.id}`, value: g[key] ?? "", style: "width:52px", onchange: e => setNum(t, g, key, e.target.value) }) : el("span", { textContent: g[key] ?? "" });
  const tierText = g => resultTier(t, g);
  // the lock-in line under a table: pick a list, wait for the opponent, or (once both have locked) see who plays what
  const lockRow = g => {
    const me = myId(), side = g.a === me ? "a" : g.b === me ? "b" : null, live = open && !round.done;
    const mine = side === "a" ? g.lockedA : side === "b" ? g.lockedB : false, theirs = side === "a" ? g.lockedB : side === "b" ? g.lockedA : false;
    const opp = side === "a" ? g.b : g.a, who = pid => t.players.find(p => p.pid === pid);
    const played = pid => {
      const p = who(pid), slot = pid === g.a ? g.pickA : g.pickB, code = slot ? listCodeOf(p, slot) : null;
      return el("span", { className: "lock-played" }, `${matchOf(pid)} plays ${slot ? `list ${slot}` : "a list that is not shown"}${code ? `: ${listSummary(code)} ` : " "}`,
        ...(code ? [el("a", { className: "row-btn", href: `index.html#list=${code}`, target: "_blank", textContent: "View" })] : []));
    };
    let parts;
    if (bothLocked(g)) parts = [played(g.a), played(g.b), el("span", { className: "result-badge ok lock-badge", textContent: "Lists locked in" })];
    else if (!live && !g.lockedA && !g.lockedB) return null;   // a game from before lock-ins existed
    else if (side && !mine && live) {
      const p = who(me), c1 = p?.listCode, c2 = p?.listCode2;
      const pick = n => sure(`lock:${g.gid ?? g.id}:${n}`, c1 && c2 && c1 !== c2 ? `Lock in list ${n}: ${listSummary(listCodeOf(p, n))}` : "Lock in my list", () => lockIn(t, g, n));
      const o = who(opp), [o1, o2] = entryCodes(o), oLink = (code, label) => code ? [`${label}: ${listSummary(code)} `, el("a", { className: "row-btn", href: `index.html#list=${code}`, target: "_blank", textContent: "View" }), " "] : [];
      parts = [el("span", { className: "lock-note" }, `${nameOf(opp)}'s lists: `, ...(!o1 ? ["not shown"] : o2 && o2 !== o1 ? [...oLink(o1, "1"), ...oLink(o2, "2")] : [...oLink(o1, "both lists")])),
        el("span", { className: "meta lock-note", textContent: `Choose one of your two lists (final, and secret until ${nameOf(opp)} has locked in too${theirs ? "; they already have" : ""}): ` }),
        ...(c1 ? [pick(1)] : []), ...(c2 && c2 !== c1 ? [pick(2)] : [])];
    }
    else if (side && mine) parts = [el("span", { className: "meta", textContent: `You locked in list ${side === "a" ? g.pickA : g.pickB}. Waiting for ${nameOf(opp)} to lock in; you will both see the lists then.` })];
    else {   // the organiser (or a visitor): the organiser also sees which list each player locked in, on tables they do not play at
      const state = (locked, pick) => (locked ? `has locked in${pick ? ` list ${pick}` : ""}` : "has not yet");
      parts = [];   // who has not locked in is shown by the lines below
    }
    if (org && live && g.gid) {   // the organiser can lock in for a player who has not (they are shown the player's lists)
      for (const sd of ["a", "b"]) {
        const pid = g[sd], done = sd === "a" ? g.lockedA : g.lockedB;
        if (done || pid === me) continue;
        const p = who(pid), [c1, c2] = entryCodes(p), two = c2 && c2 !== c1;
        parts.push(el("span", { className: "lock-note" }, el("span", { className: "meta", textContent: `${nameOf(pid)} has not locked in. Lock in for them: ` }),
          ...(c1 ? [sure(`ol:${g.gid}:${pid}:1`, two ? `List 1: ${listSummary(c1)}` : "Their list", () => lockFor(t, g, pid, 1))] : []),
          ...(two ? [sure(`ol:${g.gid}:${pid}:2`, `List 2: ${listSummary(c2)}`, () => lockFor(t, g, pid, 2))] : [])));
      }
    }
    if (org && live && (g.lockedA || g.lockedB) && g.gid) parts.push(hasResults(g)
      ? el("button", { className: "row-btn", textContent: "Unlock Lists", disabled: true, title: "Reject the results first, then the lists can be unlocked." })
      : sure(`clr:${g.gid}`, "Unlock Lists", () => clearLocks(t, g)));
    return el("tr", { className: "lock-row" }, el("td"), el("td", { colSpan: 7 }, ...parts));
  };
  const rowsOf = tables => tables.flatMap(g => {
    if (g.b === null && isTeam(t)) return [el("tr", {}, el("td", { textContent: g.id }), el("td", {}, seat(g, "a")),
      el("td", { colSpan: 2, className: "meta", textContent: "Forfeit win (empty seat)" }), el("td", {}, seat(g, "b")), el("td", { colSpan: 3 }))];
    if (g.b === null) return [el("tr", {}, el("td", { textContent: g.id }), el("td", {}, seat(g, "a")), el("td", { colSpan: 6, className: "meta", textContent: "Bye (counts as a win)" }))];
    const key = `${round.n}-${g.id}`, isOpen = ui.openKills === key;
    const c = ctx(t), left = side => (Math.min(c.tableStart(side === "a" ? g.a : g.b, g), Math.max(0, c.tableStart(side === "a" ? g.a : g.b, g) - killedPoints(t, g, side === "a" ? "b" : "a"))));
    const done = `${nameOf(g.a)} destroyed ${killedPoints(t, g, "a")} pts (${left("b")} left on ${nameOf(g.b)}'s table), ${nameOf(g.b)} destroyed ${killedPoints(t, g, "b")} pts (${left("a")} left on ${nameOf(g.a)}'s table)`;
    const hasStatus = hasResults(g) && (g.submittedBy || g.confirmed || editable), showKills = bothLocked(g) && !(opts.watch && open);
    return [el("tr", { className: "game-first " + (g.a === myId() || g.b === myId() ? "mine" : "") + (hasStatus || showKills ? " has-status" : "") }, el("td", { textContent: g.id }), el("td", {}, seat(g, "a")), el("td", {}, numField(g, "vpA")), ...(bonusOn(t) ? [el("td", {}, numField(g, "bonusA"))] : []),
      el("td", {}, seat(g, "b")), el("td", {}, numField(g, "vpB")), ...(bonusOn(t) ? [el("td", {}, numField(g, "bonusB"))] : []),
      el("td", {}, ...[editable && bothLocked(g) ? el("span", {}, el("select", { id: `res-${round.n}-${g.id}`, onchange: e => { setResult(t, g, e.target.value); commitLater(); } },
        opt("auto", g.manual || !g.result ? "Automatic" : "Automatic (from the game)", !g.manual), opt("", "- no result -", g.manual && !g.result), opt("a", `${nameOf(g.a)} wins`, g.result === "a"), opt("draw", "Draw", g.result === "draw"), opt("b", `${nameOf(g.b)} wins`, g.result === "b")),
        el("span", { className: "meta", textContent: tierText(g) }))
        : el("span", { textContent: (g.result === "a" ? `${nameOf(g.a)} wins` : g.result === "b" ? `${nameOf(g.b)} wins` : g.result === "draw" ? "Draw" : "") + tierText(g) })])),
    !showKills ? "" : el("tr", { className: "kills-row" + (hasStatus ? " has-status" : "") }, el("td"), el("td", { colSpan: 7 },
      el("button", { className: "row-btn", textContent: `${isOpen ? "Hide" : "Units destroyed"}: ${done}`, onclick: () => { ui.openKills = isOpen ? null : key; render(); } }),
      isOpen ? el("div", { className: "kill-pair" }, killList(t, g, "a", scoreable(g)), killList(t, g, "b", scoreable(g))) : "")),
    g.b !== null && hasStatus ? el("tr", { className: "status-row" }, el("td"), el("td", { colSpan: 7 }, el("div", { className: "status-line" }, resultStatus(g),
      editable && hasResults(g) ? sure(`rej:${round.n}-${g.id}`, "Reject Results", () => rejectResults(t, g)) : ""))) : "",
    opts.watch && open ? "" : lockRow(g) ?? ""];
  });
  const matchRows = isTeam(t) ? (round.matches ?? []).flatMap(m => {
    const o = matchOutcome(t, round, m, ctx(t)), A = teamLabel(t, m.a), B = m.b ? teamLabel(t, m.b) : "";
    const text = m.b === null ? `${A}: bye (counts as a win)`
      : `${A} ${o.winsA} - ${o.winsB} ${B}${o.draws ? ` (${o.draws} drawn)` : ""}: ` + (o.result === null ? "in progress" : o.result === "draw" ? "team draw" : `${o.result === "a" ? A : B} win${o.major ? " (major)" : ""}`);
    return [el("tr", { className: "match-row" }, el("th", { colSpan: 8, textContent: text })), ...rowsOf(round.tables.filter(g => g.mid === m.mid))];
  }) : rowsOf(round.tables);
  return el("div", { className: "table-wrap" }, el("table", { className: "an-table tn rnd" },
    el("thead", {}, el("tr", {}, ...["Table", "Player A", "VP", ...(bonusOn(t) ? ["Bonus"] : []), "Player B", "VP", ...(bonusOn(t) ? ["Bonus"] : []), "Result"].map(h => el("th", { textContent: h })))), el("tbody", {}, ...matchRows)));
}
// team rounds: nobody may sit twice (absent players simply have no seat)
const teamSeatsOk = tables => { const seen = tables.flatMap(g => [g.a, g.b]).filter(x => x !== null); return new Set(seen).size === seen.length; };
function renderRounds(t) {
  const last = t.rounds.at(-1), parts = [el("h2", { textContent: "Rounds" })];
  const played = t.rounds.filter(r => r.done).length;
  if (t.status === "setup") {
    parts.push(el("p", { className: "meta", textContent: isTeam(t) ? `${new Set(active(t).map(p => p.teamId)).size} teams (${active(t).length} players) registered. Starting locks the rules and draws round one.` : `${active(t).length} players registered. Starting locks the rules and draws round one.` }),
      btn("Start tournament and draw round 1", () => startTournament(t), t.status !== "setup"));
  } else {
    parts.push(el("p", { className: "meta", textContent: `Round ${played} of ${t.plannedRounds} complete${t.status === "finished" ? ". The tournament is finished." : "."}` }));
    const unfinished = last && !last.done ? last.tables.filter(g => g.b !== null && (!g.result || (g.submittedBy && !g.confirmed))).length : 0;
    const results = last && !last.done ? last.tables.some(g => g.b !== null && g.result) : false;
    // with marginal / major victories the margin must be known, so both victory point totals are needed for every decided game
    const missingVp = last && !last.done && t.rules.margins?.enabled
      ? last.tables.filter(g => g.b !== null && (g.result === "a" || g.result === "b") && !(Number.isFinite(g.vpA) && Number.isFinite(g.vpB))
        && !(wipedOut(g, "a", ctx(t)) || wipedOut(g, "b", ctx(t)))).length : 0;   // a wipe-out is a major win whatever the VP
    const bar = [];
    if (last && !last.done) {
      bar.push(btn("Finish round", () => {
          if (isTeam(t) ? !teamSeatsOk(last.tables) : !drawIsComplete(t, last.tables)) { ui.msg = isTeam(t) ? "A player is seated twice. Check the seats below." : "Every playing player must be seated exactly once. Check the seats below."; return render(); }
          last.done = true; ui.drawWarnings = []; ui.openKills = null; commit(`Round ${last.n} finished.`); }, unfinished > 0 || missingVp > 0),
        btn("Redraw round", () => redraw(t), results || last.tables.some(g => g.lockedA || g.lockedB)));
      if (unfinished) bar.push(el("span", { className: "meta", textContent: `${unfinished} table${unfinished > 1 ? "s" : ""} still need a result.` }));
      else if (missingVp) bar.push(el("span", { className: "meta", textContent: `Enter both players' victory points on ${missingVp} table${missingVp > 1 ? "s" : ""} so the margin of victory is known.` }));
    } else if (t.status === "running") {
      bar.push(btn(played < t.plannedRounds ? `Draw round ${t.rounds.length + 1}` : `Draw an extra round (${t.rounds.length + 1})`, () => drawNext(t)));
      bar.push(btn("Reopen last round", () => { last.done = false; commit(`Round ${last.n} reopened.`); }, !last));
      if (played >= t.plannedRounds) bar.push(sure("fin", "Finish tournament", () => { t.status = "finished"; ui.sub = "standings"; commit("Tournament finished."); saveResults(t); }));
    } else bar.push(btn("Reopen tournament", () => { t.status = "running"; commit("Tournament reopened."); cloud.clearResults(t.id).then(() => cloud.recomputeRatings()).catch(err => { ui.msg = `Reopened, but the saved results could not be cleared: ${problem(err)}`; render(); }); }));
    parts.push(el("div", { className: "an-pick tn-bar" }, ...bar));
    if (ui.drawWarnings.length && last && !last.done) parts.push(el("p", { className: "warn", textContent: ui.drawWarnings.join(" ") + " It could not be avoided with the players available. You can edit the seats below." }));
    if (last && !last.done) parts.push(el("p", { className: "meta", textContent: (isTeam(t) ? "Change a seat to swap two players of the same team, to sub in a teammate, or to leave it empty if someone is absent (the other team's player then wins the seat by forfeit and nobody is charged with a loss). " : "Change a seat to swap two players. ") + "Enter victory points (the result fills in) or pick the result yourself. " + (bonusOn(t) ? "Bonus points are added to a player's tournament points. " : "") + "Open \"Units destroyed\" on a table to cross off the enemy units each player destroyed; their points feed the tie-breaker." }));
    [...t.rounds].reverse().forEach((r, i) => parts.push(el("details", { open: i === 0 }, el("summary", { textContent: roundTitle(t, r) }), renderRound(t, r))));
  }
  return el("section", { className: "an-panel" }, ...parts);
}

// ---- one tournament: standings --------------------------------------------

function csvOf(t) {
  const q = s => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const lines = [["Rank", "Player", "Club", "Faction", "Points", "Played", "W", "D", "L", "Major wins", "Strength of schedule", "VP difference", "VP scored", "Points destroyed", "Points lost"].map(q).join(",")];
  stand(t).forEach(s => {
    const info = listInfo(t.players.find(p => p.pid === s.pid)?.listCode);
    lines.push([s.rank, matchOf(s.pid), profile(s.pid)?.club, info?.faction, s.points, s.played, s.w, s.d, s.l, s.majors, s.sos.toFixed(2), s.vpDiff, s.vp, s.destroyed, s.lost].map(q).join(","));
  });
  return lines.join("\r\n");
}
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
function renderStandings(t) {
  if (!isTeam(t)) return renderIndividualStandings(t, t.status === "finished" ? "Final standings" : "Standings");
  const st = teamStandings(t, ctx(t)), done = t.rounds.filter(r => r.done).length, major = t.rules.margins?.enabled;
  const rows = st.map(s => {
    const x = teamById(t, s.team), caps = x ? nameOf(x.captain) : "";
    return el("tr", { className: s.rank === 1 && done ? "hot" : "" }, el("td", { textContent: s.rank }), el("td", { textContent: s.name + (caps ? ` (captain ${caps})` : "") }), el("td", { textContent: s.points }),
      el("td", { textContent: `${s.w}-${s.d}-${s.l}` }), ...(major ? [el("td", { textContent: s.majors })] : []), el("td", { textContent: s.gameWins }),
      el("td", { textContent: s.sos.toFixed(2) }), el("td", { textContent: s.vpDiff > 0 ? `+${s.vpDiff}` : s.vpDiff }), el("td", { textContent: s.destroyed }));
  });
  return [el("section", { className: "an-panel" }, el("h2", { textContent: t.status === "finished" ? "Final team standings" : "Team standings" }),
    el("p", { className: "meta", textContent: done ? `After ${done} round${done > 1 ? "s" : ""}. Open matches are not counted yet. A team wins a match by winning more individual games than it loses.` : "No rounds finished yet." }),
    el("div", { className: "table-wrap" }, el("table", { className: "an-table tn stand" },
      el("thead", {}, el("tr", {}, ...["Rank", "Team", "Pts", "W-D-L", ...(major ? ["Major wins"] : []), "Games won", "SoS", "VP diff", "Destroyed"].map(h => el("th", { textContent: h })))), el("tbody", {}, ...rows)))),
    renderIndividualStandings(t, "Individual standings")];
}
function renderIndividualStandings(t, heading) {
  const st = stand(t), done = t.rounds.filter(r => r.done).length;
  const rows = st.map(s => {
    const info = listInfo(t.players.find(p => p.pid === s.pid)?.listCode);
    return el("tr", { className: s.dropped ? "dropped" : s.rank === 1 && done ? "hot" : "" }, el("td", { textContent: s.rank }), personCell(s.pid),
      el("td", { textContent: profile(s.pid)?.club || "-" }), el("td", { textContent: info?.faction ?? "-" }), el("td", { textContent: s.points }),
      el("td", { textContent: `${s.w}-${s.d}-${s.l}` }), ...(t.rules.margins?.enabled ? [el("td", { textContent: s.majors })] : []),
      el("td", { textContent: s.sos.toFixed(2) }), el("td", { textContent: s.vpDiff > 0 ? `+${s.vpDiff}` : s.vpDiff }), el("td", { textContent: s.vp }),
      el("td", { textContent: s.destroyed }), el("td", { textContent: s.lost }));
  });
  return el("section", { className: "an-panel" }, el("h2", { textContent: heading }),
    el("p", { className: "meta", textContent: done ? `After ${done} round${done > 1 ? "s" : ""}. Open games are not counted yet.` : "No rounds finished yet." }),
    el("div", { className: "table-wrap" }, el("table", { className: "an-table tn stand" },
      el("thead", {}, el("tr", {}, ...["Rank", "Player", "Club", "Faction", "Pts", "W-D-L", ...(t.rules.margins?.enabled ? ["Major wins"] : []), "SoS", "VP diff", "VP", "Destroyed", "Lost"].map(h => el("th", { textContent: h })))), el("tbody", {}, ...rows))),
    btn("Export standings (CSV)", () => download(`${t.name.replace(/[^\w-]+/g, "_")}-standings.csv`, csvOf(t), "text/csv")));
}


// ---- one tournament -------------------------------------------------------

// the final standings are saved when a tournament is finished: they are what wins and podium finishes are counted from
async function saveResults(t) {
  try {
    await cloud.flush(); await cloud.saveResults(t, stand(t)); await cloud.recomputeRatings();
    ui.msg = "Tournament finished. The final results are saved to the players' records" + (ratedNow(t) ? " and the ratings are updated." : `. It had fewer than ${MIN_RATED_PLAYERS} players, so it does not count for ratings.`);
  }
  catch (err) { ui.msg = `Tournament finished, but the final results could not be saved to the records: ${problem(err)}. Reopen and finish it again to retry.`; }
  render();
}

function renderTournamentView(t) {
  const org = isOrganiser(t);
  const subs = org ? [["players", "Players"], ["details", "Details"], ["rules", "Rules"], ["rounds", "Rounds"], ["standings", "Standings"]]
    : [["overview", "Overview"], ...(myOpenGame(t) ? [["game", "Current game"]] : []), ["rounds", "Rounds"], ["standings", "Standings"]];
  if (!subs.some(([k]) => k === ui.sub)) ui.sub = subs[0][0];
  const head = el("section", { className: "an-panel" }, el("h2", { textContent: t.name }),
    el("p", { className: "meta", textContent: [t.date, t.location, `${t.points} points`, isTeam(t) ? `teams of ${t.teamSize}` : "", `${t.plannedRounds} rounds`, t.status, org ? "you are the organiser" : ""].filter(Boolean).join(" - ") }),
    teamNote(t),
    el("div", { className: "site-nav" }, ...subs.map(([k, label]) => el("a", { href: "#", className: ui.sub === k ? "nav-link current" : "nav-link", textContent: label,
      onclick: e => { e.preventDefault(); ui.sub = k; ui.msg = ""; render(); } })),
      ...(org ? [] : [el("a", { href: "#", className: "nav-link", textContent: "Back", onclick: async e => { e.preventDefault(); closeTournament(); ui.msg = ""; await enterTab(); } })])));
  const body = org ? { players: renderPlayers, details: renderDetails, rules: renderRules, rounds: renderRounds, standings: renderStandings }[ui.sub]
    : { overview: renderOverview, game: renderCurrentGame, rounds: renderPlayerRounds, standings: renderStandings }[ui.sub];
  return [head, ...[].concat(body(t))];
}
// the rounds as a player or visitor sees them (a player can report their own games)
function renderPlayerRounds(t) {
  const rounds = [...t.rounds].reverse();
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Rounds" }),
    rounds.length ? el("p", { className: "meta", textContent: myId() && t.players.some(p => p.pid === myId()) ? "Your own game is on the Current game page, where you lock in a list and enter the result. The organiser can correct anything." : "" }) : el("p", { className: "meta", textContent: "No rounds have been drawn yet." }),
    ownGameCard(t),
    ...(myOpenGame(t) ? [el("h3", { textContent: "All match-ups" })] : []),
    ...rounds.map((r, i) => el("details", { open: i === 0 }, el("summary", { textContent: roundTitle(t, r) }), renderRound(t, r, { watch: true }))));
}

// ---- accounts ---------------------------------------------------------------

const statusText = () => `Signed in as ${displayName(me) || cloud.user?.email || ""}. ` + ({ saving: "Saving...", saved: "All changes saved.", offline: "Not saved yet. It will retry when the connection is back." }[cloud.status] ?? "");
const saveErrorText = () => cloud.status === "offline" && cloud.lastError ? `These results have not been saved: ${cloud.lastError}` : "";
const showStatus = () => {
  const n = document.getElementById("cloud-status"); if (n) n.textContent = statusText();
  const e = document.getElementById("game-save-error"); if (e) { e.textContent = saveErrorText(); e.hidden = !e.textContent; }
};   // updates in place, so typing is not interrupted

function renderSignIn() {
  return el("section", { className: "an-panel" }, el("h2", { textContent: "Sign in or create an account" }),
    el("p", { className: "meta", textContent: "Enter your email address and we send you a link. There is no password. The same link creates your account the first time. You only need an account to join or run tournaments; anyone can browse and view them." }),
    el("div", { className: "an-pick" },
      el("input", { type: "email", id: "signin-email", className: "paste", placeholder: "you@example.com", value: ui.email, style: "flex:0 1 260px", onchange: e => { ui.email = e.target.value; } }),
      btn("Email me a link", async () => {
        const email = document.getElementById("signin-email").value.trim();
        if (!email) { ui.authMsg = "Enter your email address."; return render(); }
        const wait = Math.ceil(((ui.signInUntil ?? 0) - Date.now()) / 1000);
        if (wait > 0) { ui.authMsg = `A link was sent a moment ago. Please check your inbox and spam folder, or wait ${wait} seconds before asking for another.`; return render(); }
        ui.email = email; ui.authMsg = "Sending..."; render();
        try { await cloud.signIn(email); ui.signInUntil = Date.now() + 60000; ui.authMsg = `Check your email (${email}) and open the link in this browser. It can take a minute to arrive, so look in your spam folder too.`; }
        catch (err) {
          const text = String(err?.message ?? err ?? "").toLowerCase();
          if (err?.status === 429 || err?.code === "over_email_send_rate_limit" || /rate limit|too many|seconds/.test(text)) {
            ui.signInUntil = Date.now() + 60000;
            ui.authMsg = "Too many sign-in emails have been requested just now. Please wait a few minutes and try again. If you already asked for a link, check your inbox and spam folder.";
          } else ui.authMsg = `Could not send the link: ${problem(err)}`;
        }
        render(); })),
    ui.authMsg ? el("p", { className: "meta", textContent: ui.authMsg }) : "");
}
async function signOut() {
  try { if (!(await cloud.signOut())) { ui.msg = "Some changes have not reached the database yet. Try again when you are back online."; return render(); } }
  catch (err) { ui.msg = `Could not sign out: ${problem(err)}`; return render(); }
  me = null; closeTournament(); ui.mine = null; ui.tab = "directory"; ui.msg = "Signed out."; ui.authMsg = "";
  await enterTab();
}

// ---- page -----------------------------------------------------------------

function renderPage() {
  const needsProfile = !!cloud.user && !me;   // a new account must create its profile before anything else
  const tabs = needsProfile ? [] : cloud.user ? [["directory", "Find a tournament"], ["mine", "My tournaments"]] : [["directory", "Find a tournament"], ["signin", "Sign in"]];
  const body = needsProfile ? renderProfileEdit()
    : ui.t ? renderTournamentView(ui.t)
    : ui.loading && ui.tid ? el("p", { className: "meta", textContent: "Loading..." })
    : !cloud.user && (ui.tab === "mine" || ui.tab === "profile") ? renderSignIn()
    : ui.tab === "player" ? renderProfile()
    : ui.tab === "signin" ? (cloud.user ? renderProfile() : renderSignIn())
    : ui.tab === "profile" ? renderProfile() : ui.tab === "mine" ? renderMine() : renderDirectory();
  return [...renderNav(!ui.t && ui.tab === "profile" ? "profile" : !ui.t && ui.tab === "player" ? "rankings" : "tournament"),
    cloud.user ? el("div", { className: "an-panel tn-account" }, el("span", { id: "cloud-status", className: "meta", textContent: statusText() }), btn("Sign out", signOut)) : "",
    !tabs.length ? "" : el("div", { className: "site-nav" }, ...tabs.map(([k, label]) => el("a", { href: "#", className: !ui.t && ui.tab === k ? "nav-link current" : "nav-link", textContent: label,
      onclick: async e => { e.preventDefault(); closeTournament(); if (ui.viewing) { ui.viewing = null; history.replaceState(null, "", location.pathname); } if (ui.editProfile) { ui.editProfile = false; history.replaceState(null, "", location.pathname); } ui.tab = k; ui.msg = ""; ui.confirm = null; await enterTab(); } }))),
    ui.msg ? el("p", { className: "an-panel tn-msg", textContent: ui.msg }) : "", ...[].concat(body), renderCardView()].flat();
}
function render() {
  const focus = document.activeElement?.id, pos = document.activeElement?.selectionStart;
  document.getElementById("app").replaceChildren(...renderPage());
  if (focus) { const n = document.getElementById(focus); if (n) { n.focus(); try { if (pos != null) n.setSelectionRange(pos, pos); } catch { /* number inputs have no selection */ } } }
}
// load what the current tab shows
async function enterTab() {
  if (ui.tab === "directory") return searchDirectory();
  if (ui.tab === "mine" && cloud.user) return loadMine();
  if (ui.tab === "profile" || ui.tab === "player") {
    if (ui.tab === "profile") ui.viewing = null;
    ui.profileForm = null; ui.stats = null; ui.rating = null; ui.games = null; ui.viewList = null; ui.historyAll = false;
    const pid = ui.viewing ?? me?.id;
    if (pid) {
      ui.loading = true; render();
      try { if (ui.viewing && !people.has(pid)) for (const p of await cloud.profiles([pid])) people.set(p.id, p); } catch { /* shown as not found */ }
      ui.loading = false;
      if (!people.has(pid)) return render();
      try { ui.stats = await cloud.stats(pid); } catch { /* the record is optional */ }
      if (viewingMe() && cloud.user) { try { ui.cal = await cloud.mine(); } catch { ui.cal = null; /* the calendar is optional */ } }
      try {
        const [R, games] = await Promise.all([cloud.ratings(pid), cloud.gamesOf(pid)]);
        const ids = [...new Set(games.map(g => g.opp_id))].filter(id => !people.has(id));
        for (const p of await cloud.profiles(ids)) people.set(p.id, p);
        ui.rating = R; ui.games = games;
      } catch (err) { ui.rating = { rows: [], ranks: [], history: [] }; ui.games = []; ui.msg = `Could not load the rating and games: ${problem(err)}`; }
    }
  }
  render();
}

// who is signed in, and do they have a profile?
async function loadAccount() {
  me = null;
  if (!cloud.user) return;
  try { me = await cloud.myProfile(); if (me) people.set(me.id, me); } catch (err) { ui.msg = `Could not load your profile: ${problem(err)}`; }
}
async function onAuth() {
  await loadAccount();
  if (cloud.user && !me) { ui.tab = "profile"; ui.msg = "Welcome! Please create your profile before using the tools."; }
  else if (cloud.user && ui.tab === "signin") ui.tab = "mine";
  if (cloud.user && !me) { closeTournament(false); await enterTab(); return; }
  if (ui.t) await openTournament(ui.t.id, { push: false }); else await enterTab();
}
// the address names the tournament: ?t=<id>
const routeId = () => { const q = new URLSearchParams(location.search); return q.get("t") ?? q.get("view"); };
async function route() {
  if (playerParam()) { closeTournament(false); ui.viewing = playerParam(); ui.tab = "player"; return enterTab(); }
  ui.viewing = null;
  if (profileParam() && cloud.user) { ui.editProfile = profileParam() === "edit"; closeTournament(false); ui.tab = "profile"; return enterTab(); }
  ui.editProfile = false;
  const id = routeId();
  if (id) await openTournament(id, { push: false }); else { closeTournament(false); await enterTab(); }
}
window.addEventListener("popstate", () => route());

async function startTournamentPage() {
  try {
    data = await loadData();
    if (!cloud.enabled) { document.getElementById("app").textContent = "The tournament service is not set up (cloud-config.js is missing)."; return; }
    cloud.onStatus = showStatus;
    await cloud.init(onAuth);
    await loadAccount();
    const id = routeId(), pending = storeGet(PENDING_KEY, null);
    ui.editProfile = !!cloud.user && !!me && profileParam() === "edit";
    if (cloud.user && !me) { ui.tab = "profile"; ui.msg = "Welcome! Please create your profile before using the tools."; }
    else if (playerParam()) { ui.viewing = playerParam(); ui.tab = "player"; }
    else ui.tab = profileParam() ? "profile" : cloud.user ? "mine" : "directory";
    if (cloud.user && !me) { ui.tab = "profile"; await enterTab(); return; }
    if (id) await openTournament(id, { push: false });
    else if (cloud.user && pending?.t?.id) await openTournament(pending.t.id, { push: false });   // resume unsaved organiser changes
    else await enterTab();
  } catch (err) {
    console.error("Tournament page failed to start:", err);
    document.getElementById("app").textContent = `Could not start: ${problem(err)}`;
  }
}
startTournamentPage();
