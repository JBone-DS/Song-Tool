// The testbed: runs the real tournament page (cloud.js, cloud-core.js, tournament.js, unchanged) against a SEPARATE test Supabase
// project that holds fake players, and adds a bar at the top to become any of them. Nothing here can reach the live database.
(() => {
  const LIVE = "jrweniudveeolmydzsng";   // the live project's reference: the testbed refuses to run against it
  const cfg = window.SONG_CLOUD ?? {}, people = window.TESTBED_PEOPLE ?? [], PASSWORD = window.TESTBED_PASSWORD;
  const css = el("style", { textContent: `
    #tb-bar { position: sticky; top: 0; z-index: 50; background: #E6C34A; color: #1C2127; padding: 6px 12px; font: 14px/1.4 system-ui, sans-serif; border-bottom: 2px solid #1C2127; }
    #tb-bar .tb-row { display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: center; }
    #tb-bar b.tb-tag { background: #1C2127; color: #E6C34A; padding: 1px 8px; border-radius: 4px; letter-spacing: .08em; }
    #tb-bar select, #tb-bar button { font: inherit; padding: 3px 6px; border-radius: 5px; border: 1px solid #1C2127; background: #fff; color: #1C2127; }
    #tb-bar button { cursor: pointer; } #tb-bar button:disabled { opacity: .5; cursor: default; }
    #tb-bar details { margin-top: 4px; } #tb-bar summary { cursor: pointer; } #tb-bar ol { margin: 6px 0 4px 20px; padding: 0; } #tb-bar li { margin: 3px 0; }
    #tb-bar code { background: rgba(255,255,255,.55); padding: 0 4px; border-radius: 3px; }
    #tb-msg { font-weight: 600; } #tb-msg.bad { color: #8a1c1c; }
  ` });
  document.head.append(css);

  const select = el("select", { id: "tb-who", disabled: true, title: "Become this person. Each browser tab remembers its own person, so open a second tab to be two people at once." },
    el("option", { value: "" }, "Visitor (not signed in)"));
  const groups = { organiser: "Organiser", player: "Players", newcomer: "Account without a profile" };
  for (const [role, label] of Object.entries(groups)) {
    const g = el("optgroup", { label });
    people.filter(p => p.role === role).forEach(p => g.append(el("option", { value: p.email, textContent: `${p.nickname} - ${p.note}` })));
    if (g.children.length) select.append(g);
  }
  const msg = el("span", { id: "tb-msg" });
  const say = (text, bad = false) => { msg.textContent = text; msg.className = bad ? "bad" : ""; };
  const create = el("button", { type: "button", textContent: "Create the test accounts", onclick: () => makeAccounts() });
  const steps = el("details", {}, el("summary", { textContent: "Set-up steps (once)" }),
    el("ol", {},
      el("li", {}, "Create a second, free Supabase project just for testing (never the live one). In it: SQL Editor, paste the whole of ", el("code", { textContent: "schema.sql" }), ", Run."),
      el("li", {}, "In the test project: Authentication, Sign In / Providers, Email: turn OFF \"Confirm email\" and save."),
      el("li", {}, "Project Settings, API Keys: copy the Project URL and the publishable key into ", el("code", { textContent: "testbed-config.js" }), ", then reload this page."),
      el("li", {}, "Press ", el("b", { textContent: "Create the test accounts" }), " (once; it makes 26 fake accounts, all with the same password)."),
      el("li", {}, "In the test project's SQL Editor, paste and run ", el("code", { textContent: "testbed-seed.sql" }), ". Run it again whenever you want to reset the testbed."),
      el("li", {}, "Choose a person in the box above. Use a second browser tab to be another person at the same time.")),
    el("p", {}, create));
  const bar = el("div", { id: "tb-bar" },
    el("div", { className: "tb-row" }, el("b", { className: "tb-tag", textContent: "TESTBED" }), el("span", { textContent: "Test database with fake players. The live site is not touched." }),
      el("label", {}, "Acting as: ", select), msg), steps);
  document.body.prepend(bar);

  // ---- guard rails ----
  if (!cfg.url || !cfg.key) {
    steps.open = true;
    say("Not set up yet: follow the steps below.");
    document.getElementById("app").append(el("section", { className: "an-panel" }, el("h2", { textContent: "Testbed" }),
      el("p", { textContent: "This page runs the tournament tools against a separate test database. Fill in testbed-config.js first (see the set-up steps in the yellow bar)." })));
    return;
  }
  if (cfg.url.includes(LIVE)) {
    say("STOP: testbed-config.js points at the LIVE database. Use a separate test project.", true);
    document.getElementById("app").textContent = "The testbed refused to start because it was pointed at the live database.";
    return;
  }

  // ---- one sign-in per browser tab (sessionStorage), so two tabs can be two people ----
  const orig = window.supabase.createClient;
  window.supabase.createClient = (url, key, opts = {}) => orig(url, key, { ...opts, auth: { ...(opts.auth ?? {}), storage: window.sessionStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });

  // the Tournaments link stays in the testbed; the other pages are the live site's
  document.addEventListener("click", e => {
    const a = e.target.closest?.("a[href]");
    const h = a?.getAttribute("href") ?? "";
    if (/^tournament\.html(\?|$)/.test(h)) { e.preventDefault(); location.href = h.replace("tournament.html", "testbed.html"); }
  }, true);

  // ---- making the fake accounts (an ordinary sign-up for each, using a throwaway connection) ----
  async function makeAccounts() {
    create.disabled = true;
    try {
      const c = window.supabase.createClient(cfg.url, cfg.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
      let made = 0, had = 0;
      for (const p of people) {
        const { data, error } = await c.auth.signUp({ email: p.email, password: PASSWORD });
        if (error) {
          if (error.code === "user_already_exists" || /already|registered/i.test(error.message)) { had++; continue; }
          if (error.status === 429 || /rate limit|too many/i.test(error.message)) {
            const emailLimit = error.code === "over_email_send_rate_limit" || /email/i.test(error.message);
            throw new Error(`Supabase refused: "${error.message}". ` + (emailLimit
              ? "This means it is trying to send confirmation emails: turn OFF \"Confirm email\" (Authentication, Sign In / Providers, Email), save, then press the button again."
              : "Wait 5 minutes and press the button again: accounts already made are skipped."));
          }
          throw error;
        }
        if (data.user && data.user.identities?.length === 0) { had++; continue; }
        if (!data.session) throw new Error("The accounts need email confirmation. In the test project turn OFF \"Confirm email\" (Authentication, Sign In / Providers, Email), delete the accounts it made (Authentication, Users) and try again.");
        made++;
        say(`Creating accounts: ${made + had} of ${people.length}...`);
      }
      say(`Done: ${made} accounts created${had ? `, ${had} already existed` : ""}. Now run testbed-seed.sql in the test project's SQL Editor.`);
    } catch (err) { say(err.message || String(err), true); }
    create.disabled = false;
  }

  // ---- switching person ----
  async function switchTo(email) {
    select.disabled = true;
    try {
      if (cloud.dirty()) { await cloud.flush(); if (cloud.dirty()) { say("Unsent organiser changes are still being saved. Try again in a moment.", true); return; } }
      if (!email) { if (!(await cloud.signOut())) { say("Unsent changes are still being saved. Try again in a moment.", true); return; } say("Signed out: you are a visitor."); return; }
      const { error } = await cloud.client.auth.signInWithPassword({ email, password: PASSWORD });
      if (error) say(`Could not sign in as that person (${error.message}). Have you pressed "Create the test accounts"?`, true);
      else say("");
    } catch (err) { say(err.message || String(err), true); }
    finally { select.disabled = false; sync(); }
  }
  select.addEventListener("change", () => switchTo(select.value));
  const sync = () => { const now = cloud.user?.email ?? ""; if (select.value !== now && [...select.options].some(o => o.value === now)) select.value = now; else if (select.value !== now && !now) select.value = ""; };

  // ---- load the real page ----
  const load = src => new Promise((ok, fail) => { const s = document.createElement("script"); s.src = src; s.async = false; s.onload = ok; s.onerror = () => fail(new Error(`Could not load ${src}`)); document.body.append(s); });
  (async () => {
    for (const src of ["cloud-core.js", "cloud.js", "tournament.js"]) await load(src);
    const wait = setInterval(() => { if (cloud.client) { clearInterval(wait); select.disabled = false; sync(); setInterval(sync, 800); } }, 250);
  })().catch(err => say(err.message, true));
})();
