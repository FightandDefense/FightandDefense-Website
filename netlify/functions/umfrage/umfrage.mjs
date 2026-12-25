// Anonyme Umfragen – Fight & Defense
// Gespeichert werden nur die Antworten: kein Name, keine E-Mail, keine IP-Adresse, keine Uhrzeit.
import { randomUUID, randomInt, createHash, timingSafeEqual } from "node:crypto";
import { getStore } from "./blobs.mjs";

export const config = {
  path: "/api/umfrage",
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

// Unter dieser Zahl von Antworten wird nichts ausgewertet (gilt auch je Gruppe).
const MINDESTZAHL = 5;
const TYPEN = ["auswahl", "mehrfach", "skala", "text"];

class Fehler extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

const json = (daten, status = 200) =>
  new Response(JSON.stringify(daten), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const text = (wert, max) => (typeof wert === "string" ? wert.trim().slice(0, max) : "");

const neueId = () => {
  const zeichen = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: 8 }, () => zeichen[randomInt(zeichen.length)]).join("");
};

function pruefePasswort(eingabe) {
  const soll = process.env.UMFRAGE_PASSWORT || "";
  if (soll.length < 12)
    throw new Fehler(503, "In Netlify fehlt die Variable UMFRAGE_PASSWORT (mindestens 12 Zeichen).");
  const hash = (s) => createHash("sha256").update(String(s ?? "")).digest();
  if (!timingSafeEqual(hash(eingabe), hash(soll))) throw new Fehler(401, "Das Passwort stimmt nicht.");
}

async function lade(store, id) {
  if (typeof id !== "string" || !/^[a-z0-9]{8}$/.test(id)) throw new Fehler(404, "Diese Umfrage gibt es nicht.");
  const u = await store.get(`umfrage/${id}`, { type: "json" });
  if (!u) throw new Fehler(404, "Diese Umfrage gibt es nicht.");
  return u;
}

const schluessel = async (store, prefix) => (await store.list({ prefix })).blobs.map((b) => b.key);

async function inPaketen(liste, fn, groesse = 20) {
  const ergebnis = [];
  for (let i = 0; i < liste.length; i += groesse)
    ergebnis.push(...(await Promise.all(liste.slice(i, i + groesse).map(fn))));
  return ergebnis;
}

function bereinige(eingabe) {
  const titel = text(eingabe?.titel, 120);
  if (!titel) throw new Fehler(400, "Bitte gib der Umfrage einen Titel.");
  const roh = Array.isArray(eingabe.fragen) ? eingabe.fragen.slice(0, 40) : [];
  if (!roh.length) throw new Fehler(400, "Bitte füge mindestens eine Frage hinzu.");
  const fragen = roh.map((f, i) => {
    const nr = `Frage ${i + 1}`;
    if (!TYPEN.includes(f?.typ)) throw new Fehler(400, `${nr}: unbekannter Fragetyp.`);
    const frage = { id: `f${i + 1}`, typ: f.typ, text: text(f.text, 300), pflicht: !!f.pflicht };
    if (!frage.text) throw new Fehler(400, `${nr}: Der Fragetext fehlt.`);
    if (f.typ === "auswahl" || f.typ === "mehrfach") {
      const o = (Array.isArray(f.optionen) ? f.optionen : []).map((x) => text(x, 120)).filter(Boolean);
      frage.optionen = [...new Set(o)].slice(0, 20);
      if (frage.optionen.length < 2) throw new Fehler(400, `${nr}: Es braucht mindestens zwei Antworten.`);
    }
    if (f.typ === "skala") {
      frage.links = text(f.links, 40);
      frage.rechts = text(f.rechts, 40);
    }
    return frage;
  });
  return { titel, einleitung: text(eingabe.einleitung, 1000), fragen };
}

function pruefeAntworten(u, eingabe) {
  const werte = {};
  const texte = {};
  for (const f of u.fragen) {
    const a = eingabe?.[f.id];
    let gueltig = false;
    if (f.typ === "text") {
      const t = text(a, 1000);
      if (t) { texte[f.id] = t; gueltig = true; }
    } else if (f.typ === "mehrfach") {
      const w = Array.isArray(a)
        ? [...new Set(a)].filter((n) => Number.isInteger(n) && n >= 0 && n < f.optionen.length) : [];
      if (w.length) { werte[f.id] = w.sort((x, y) => x - y); gueltig = true; }
    } else {
      const [min, max] = f.typ === "skala" ? [1, 5] : [0, f.optionen.length - 1];
      if (Number.isInteger(a) && a >= min && a <= max) { werte[f.id] = a; gueltig = true; }
    }
    if (f.pflicht && !gueltig) throw new Fehler(400, `Bitte beantworte noch: „${f.text}“`);
  }
  if (!Object.keys(werte).length && !Object.keys(texte).length)
    throw new Fehler(400, "Bitte beantworte mindestens eine Frage.");
  return { werte, texte };
}

function zaehle(fragen, antworten) {
  const ergebnis = {};
  for (const f of fragen) {
    if (f.typ === "text") continue;
    const zahlen = new Array(f.typ === "skala" ? 5 : f.optionen.length).fill(0);
    let n = 0;
    for (const a of antworten) {
      const w = a[f.id];
      if (w === undefined) continue;
      n++;
      if (f.typ === "skala") zahlen[w - 1]++;
      else for (const x of [].concat(w)) zahlen[x]++;
    }
    ergebnis[f.id] = { n, zahlen };
    if (f.typ === "skala" && n)
      ergebnis[f.id].schnitt = zahlen.reduce((s, z, i) => s + z * (i + 1), 0) / n;
  }
  return ergebnis;
}

// Kleine Gruppen ausblenden. Blieben dabei nur 1 bis 4 Personen übrig, ließen sich deren
// Antworten aus der Gesamtzahl zurückrechnen. Dann wird die nächstgrößere Gruppe mit ausgeblendet.
export function sichtbareGruppen(gruppen) {
  const sortiert = gruppen.filter((g) => g.antworten.length).sort((a, b) => a.antworten.length - b.antworten.length);
  let ausgeblendet = 0;
  while (sortiert.length && (sortiert[0].antworten.length < MINDESTZAHL || (ausgeblendet > 0 && ausgeblendet < MINDESTZAHL)))
    ausgeblendet += sortiert.shift().antworten.length;
  return { sichtbar: gruppen.filter((g) => sortiert.includes(g)), ausgeblendet };
}

async function auswertung(store, u, nach) {
  const keys = await schluessel(store, `antwort/${u.id}/`);
  const basis = { umfrage: u, teilnahmen: keys.length, mindestzahl: MINDESTZAHL };
  if (u.status !== "geschlossen") return { ...basis, gesperrt: "offen" };
  if (keys.length < MINDESTZAHL) return { ...basis, gesperrt: "zu_wenige" };

  const antworten = (await inPaketen(keys, (k) => store.get(k, { type: "json" }))).filter(Boolean);
  const texte = {};
  for (const f of u.fragen.filter((f) => f.typ === "text"))
    texte[f.id] = await inPaketen(await schluessel(store, `text/${u.id}/${f.id}/`), (k) => store.get(k));

  const daten = { ...basis, gesamt: zaehle(u.fragen, antworten), texte };
  const frage = u.fragen.find((f) => f.id === nach && f.typ === "auswahl");
  if (frage) {
    const gruppen = [...frage.optionen, "Ohne Angabe"].map((name, i) => ({
      name,
      antworten: antworten.filter((a) => (i < frage.optionen.length ? a[frage.id] === i : a[frage.id] === undefined)),
    }));
    const { sichtbar, ausgeblendet } = sichtbareGruppen(gruppen);
    daten.gruppen = sichtbar.map((g) => ({ name: g.name, n: g.antworten.length, ergebnis: zaehle(u.fragen, g.antworten) }));
    daten.ausgeblendet = ausgeblendet;
    daten.nach = frage.id;
  }
  return daten;
}

async function verwalte(store, e) {
  pruefePasswort(e.passwort);
  const speichern = (u) => store.setJSON(`umfrage/${u.id}`, u);

  if (e.aktion === "liste") {
    const keys = await schluessel(store, "umfrage/");
    const alle = (await inPaketen(keys, (k) => store.get(k, { type: "json" }))).filter(Boolean);
    const liste = await inPaketen(alle, async (u) => ({
      id: u.id, titel: u.titel, status: u.status, erstellt: u.erstellt, fragen: u.fragen.length,
      teilnahmen: u.status === "entwurf" ? 0 : (await schluessel(store, `antwort/${u.id}/`)).length,
    }), 5);
    return liste.sort((a, b) => b.erstellt.localeCompare(a.erstellt));
  }
  if (e.aktion === "speichern") {
    const inhalt = bereinige(e.umfrage);
    if (e.id) {
      const alt = await lade(store, e.id);
      if (alt.status !== "entwurf") throw new Fehler(409, "Eine gestartete Umfrage lässt sich nicht mehr ändern.");
      const neu = { ...alt, ...inhalt };
      await speichern(neu);
      return neu;
    }
    const neu = { id: neueId(), status: "entwurf", erstellt: new Date().toISOString(), ...inhalt };
    await speichern(neu);
    return neu;
  }

  const u = await lade(store, e.id);
  switch (e.aktion) {
    case "laden": return u;
    case "starten":
      if (u.status !== "entwurf") throw new Fehler(409, "Diese Umfrage wurde schon gestartet.");
      u.status = "offen";
      await speichern(u);
      return u;
    case "schliessen":
      if (u.status !== "offen") throw new Fehler(409, "Diese Umfrage läuft gerade nicht.");
      u.status = "geschlossen";
      await speichern(u);
      return u;
    case "auswertung": return auswertung(store, u, e.nach);
    case "loeschen": {
      const keys = [...(await schluessel(store, `antwort/${u.id}/`)), ...(await schluessel(store, `text/${u.id}/`))];
      await inPaketen(keys, (k) => store.delete(k));
      await store.delete(`umfrage/${u.id}`);
      return { ok: true };
    }
  }
  throw new Fehler(400, "Unbekannte Aktion.");
}

export default async (req) => {
  try {
    const store = getStore({ name: "umfragen", consistency: "strong" });
    if (req.method === "GET") {
      const u = await lade(store, new URL(req.url).searchParams.get("id"));
      if (u.status === "entwurf") throw new Fehler(404, "Diese Umfrage gibt es nicht.");
      if (u.status === "geschlossen") return json({ titel: u.titel, status: u.status });
      return json({ id: u.id, titel: u.titel, einleitung: u.einleitung, status: u.status, fragen: u.fragen });
    }
    if (req.method !== "POST") throw new Fehler(405, "Nicht erlaubt.");
    const roh = await req.text();
    if (roh.length > 100_000) throw new Fehler(413, "Das ist zu viel Text.");
    let e;
    try { e = JSON.parse(roh); } catch { throw new Fehler(400, "Ungültige Anfrage."); }
    if (!e || typeof e !== "object") throw new Fehler(400, "Ungültige Anfrage.");

    if (e.aktion === "antworten") {
      const u = await lade(store, e.id);
      if (u.status !== "offen") throw new Fehler(409, "Diese Umfrage ist beendet.");
      const { werte, texte } = pruefeAntworten(u, e.antworten);
      // Freitexte liegen getrennt, damit sie sich keiner Gruppe oder anderen Antwort zuordnen lassen.
      await Promise.all(Object.entries(texte).map(([f, t]) => store.set(`text/${u.id}/${f}/${randomUUID()}`, t)));
      await store.setJSON(`antwort/${u.id}/${randomUUID()}`, werte);
      return json({ ok: true });
    }
    return json(await verwalte(store, e));
  } catch (f) {
    if (f instanceof Fehler) return json({ fehler: f.message }, f.status);
    console.error("Umfrage-Fehler:", f?.name, f?.message);
    return json({ fehler: "Da ist etwas schiefgelaufen. Bitte versuch es gleich noch einmal." }, 500);
  }
};
