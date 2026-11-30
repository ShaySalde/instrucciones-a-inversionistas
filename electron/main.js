// ==============================================================================
//  Instrucciones a Inversionistas — proceso principal de Electron
//  - Sirve el HTML (renderer/index.html) como app de escritorio.
//  - Guarda la configuración de correo con la contraseña CIFRADA por el sistema
//    operativo (DPAPI en Windows / Keychain en macOS) vía safeStorage.
//  - Envía los reportes por SMTP de Gmail con el Excel adjunto (nodemailer).
//  - Mantiene un directorio persistente inversionista(NIT) -> correo.
// ==============================================================================
const { app, BrowserWindow, ipcMain, safeStorage, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const nodemailer = require("nodemailer");

// ---- Rutas de datos del usuario (persisten entre sesiones y actualizaciones) ----
const settingsPath = () => path.join(app.getPath("userData"), "settings.json");
const directoryPath = () => path.join(app.getPath("userData"), "directory.json");
const siigoAccountsPath = () => path.join(app.getPath("userData"), "siigo-accounts.json");

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch (_) { return fallback; }
}
function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

// ---- Configuración de correo ---------------------------------------------------
// settings.json: { fromEmail, fromName, passwordEnc (base64), passwordPlain? }
function loadSettingsRaw() { return readJson(settingsPath(), {}); }

// Iconos de la firma (teléfono, correo, web, ubicación) empaquetados en
// electron/sig-assets. Se incrustan inline (CID) al enviar; la vista previa
// los recibe como data URL vía getSettingsPublic().
const SIG_ASSET_DIR = path.join(__dirname, "sig-assets");
const SIG_ICON_NAMES = ["phone", "mail", "web", "pin"];
function sigAssetDataUrls() {
  const out = {};
  for (const n of SIG_ICON_NAMES) {
    try {
      out["sig-" + n] = "data:image/png;base64," +
        fs.readFileSync(path.join(SIG_ASSET_DIR, n + ".png")).toString("base64");
    } catch (_) { /* icono ausente */ }
  }
  return out;
}

function getSettingsPublic() {
  const s = loadSettingsRaw();
  return {
    fromEmail: s.fromEmail || "",
    fromName: s.fromName || "",
    hasPassword: !!(s.passwordEnc || s.passwordPlain),
    signatureHtml: s.signatureHtml || "",
    logoDataUrl: s.signatureLogo
      ? ("data:" + (s.signatureLogoType || "image/png") + ";base64," + s.signatureLogo)
      : "",
    sigAssets: sigAssetDataUrls(),
    signatureFields: s.signatureFields || null,
  };
}

// Texto plano -> HTML seguro (para el cuerpo del correo cuando se envía en HTML).
function textToHtml(t) {
  return String(t == null ? "" : t)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\r\n|\r|\n/g, "<br>");
}

function getPassword() {
  const s = loadSettingsRaw();
  if (s.passwordEnc) {
    try {
      const buf = Buffer.from(s.passwordEnc, "base64");
      if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf);
    } catch (_) { /* cae al plano si existe */ }
  }
  return s.passwordPlain || "";
}

function saveSettings({ fromEmail, fromName, appPassword, signatureHtml, signatureFields, signatureLogo, signatureLogoClear }) {
  const s = loadSettingsRaw();
  s.fromEmail = (fromEmail || "").trim();
  s.fromName = (fromName || "").trim();
  // Firma: se guardan los campos (para el formulario) y el HTML ya armado (para enviar).
  if (signatureFields && typeof signatureFields === "object") s.signatureFields = signatureFields;
  if (typeof signatureHtml === "string") s.signatureHtml = signatureHtml;
  // Logo de la firma: viene como data URL; se guarda tipo + base64. `clear` lo quita.
  if (signatureLogoClear) {
    delete s.signatureLogo; delete s.signatureLogoType;
  } else if (typeof signatureLogo === "string" && signatureLogo.startsWith("data:")) {
    const m = signatureLogo.match(/^data:([^;]+);base64,(.*)$/);
    if (m) { s.signatureLogoType = m[1]; s.signatureLogo = m[2]; }
  }
  // Solo actualiza la contraseña si se envió una nueva (no vacía).
  if (typeof appPassword === "string" && appPassword.trim().length) {
    const pass = appPassword.trim();
    delete s.passwordPlain;
    if (safeStorage.isEncryptionAvailable()) {
      s.passwordEnc = safeStorage.encryptString(pass).toString("base64");
    } else {
      // Sin cifrado del SO disponible: se guarda en claro como último recurso.
      delete s.passwordEnc;
      s.passwordPlain = pass;
    }
  }
  writeJson(settingsPath(), s);
  return getSettingsPublic();
}

// Datos editables de la firma (el usuario los cambia con un formulario visual).
const DEFAULT_SIGNATURE_FIELDS = {
  name: "Shayna Hernandez Ortega",
  cargo: "Analista de tesoreria",
  phone: "605 3356573",
  email: "shernandez@liquitech.co",
  web: "liquitech.co",
  address: "Bc Empresarial, Cra. 24 #1A - 24 Oficina 1201, Puerto Colombia",
};

// Firma corporativa de fábrica (Liquitech). El logo se lee de electron/firma-logo.png
// y se incrusta inline al enviar. {{logo}} marca dónde va el logo. El HTML lo arma
// el renderer a partir de los campos; esto es el valor inicial de fábrica.
const DEFAULT_SIGNATURE_HTML =
`<table cellpadding="0" cellspacing="0" border="0" style="font-family:Arial,Helvetica,sans-serif;color:#1D1D1B"><tr>
<td style="padding:0 18px 0 0;vertical-align:middle">{{logo}}</td>
<td style="padding:0 20px 0 0;vertical-align:middle;border-right:2px solid #775CF8">
<div style="font-size:21px;font-weight:bold;color:#111;line-height:1.15">Shayna Hernandez Ortega</div>
<div style="font-size:15px;color:#333;margin-top:3px">Analista de tesoreria</div>
</td>
<td style="padding:0 0 0 20px;vertical-align:middle;font-size:14px;line-height:2;color:#1D1D1B">
<div><img src="cid:sig-phone" height="13" alt="" style="vertical-align:middle;border:0">&nbsp;&nbsp;<a href="tel:6053356573" style="color:#1D1D1B;text-decoration:underline">605 3356573</a></div>
<div><img src="cid:sig-mail" height="11" alt="" style="vertical-align:middle;border:0">&nbsp;&nbsp;<a href="mailto:shernandez@liquitech.co" style="color:#1D1D1B;text-decoration:underline">shernandez@liquitech.co</a></div>
<div><img src="cid:sig-web" height="13" alt="" style="vertical-align:middle;border:0">&nbsp;&nbsp;<a href="https://liquitech.co" style="color:#1D1D1B;text-decoration:underline">liquitech.co</a></div>
<div><img src="cid:sig-pin" height="13" alt="" style="vertical-align:middle;border:0">&nbsp;&nbsp;Bc Empresarial, Cra. 24 #1A - 24 Oficina 1201, Puerto Colombia</div>
</td></tr></table>
<div style="height:7px;background:#775CF8;margin:14px 0 12px"></div>
<div style="font-family:Arial,Helvetica,sans-serif;font-size:10.5px;color:#5b5b5b;line-height:1.5;text-align:justify"><b>MANEJO Y PROTECCIÓN DE DATOS PERSONALES -</b> Este mensaje (incluyendo cualquier archivo adjunto) se dirige exclusivamente a su destinatario y contiene información personal confidencial y/o privilegiada que se encuentra protegida por la Ley. En consecuencia, la información aquí contenida sólo puede ser utilizada por la persona o compañía a la cual está dirigido. Si ha recibido este mensaje por error, por favor comuníquese inmediatamente con nosotros por esta misma vía, <b>DE NINGUNA MANERA REPRODUZCA O REENVÍE EL MISMO</b> y proceda <b>POR TANTO</b> a su <b>INMEDIATA eliminación</b>. Recuerde que los datos personales aquí contenidos pertenecen a cada uno de sus Titulares y/o <b>LIQUITECH SAS</b>, y que su Tratamiento sólo se encuentra legitimado si se cuenta con autorización para un Responsable determinado y con unas finalidades previamente informadas a éste, <b>SIENDO GRAVOSAS LAS SANCIONES LEGALES POR EL USO O REPRODUCCIÓN DE LA INFORMACIÓN O TEXTOS CONTENIDOS A QUE SE REFIERA.</b> En consecuencia queda prohibido su Tratamiento y cesión so pena de sanciones civiles, administrativas, e incluso penales. Finalmente, señalamos que es responsabilidad del destinatario protegerse de la existencia de posibles virus informáticos que pudiera llegar a tener el correo o cualquier anexo a él, razón por la cual <b>LIQUITECH SAS</b> no aceptará responsabilidad alguna por daños causados por cualquier virus transmitido en este correo.</div>`;

// Deja la firma de fábrica SOLO si el usuario aún no tiene firma (no la pisa).
function seedSettingsOnce() {
  const s = loadSettingsRaw();
  let changed = false;
  if (s.signatureHtml === undefined && !s.signatureLogo) {
    s.signatureHtml = DEFAULT_SIGNATURE_HTML;
    changed = true;
  }
  if (s.signatureFields === undefined) {
    s.signatureFields = DEFAULT_SIGNATURE_FIELDS;
    changed = true;
  }
  if (changed) {
    if (!s.signatureLogo) {
      try {
        s.signatureLogo = fs.readFileSync(path.join(__dirname, "firma-logo.png")).toString("base64");
        s.signatureLogoType = "image/png";
      } catch (_) { /* sin logo si falta el archivo */ }
    }
    writeJson(settingsPath(), s);
  }
}

function makeTransport() {
  const s = loadSettingsRaw();
  const pass = getPassword();
  if (!s.fromEmail || !pass) {
    throw new Error("Falta configurar el correo remitente o la contraseña de aplicación.");
  }
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: s.fromEmail, pass },
  });
}

// ---- Directorio inversionista(Nombre + NIT) -> correos -------------------------
// directory.json: { [invId]: { name, nit, emails:[..] } }.
// Identidad = Nombre + NIT (dos inversionistas distintos pueden compartir el mismo
// NIT, p. ej. BTG y Skandia). Se migra el formato antiguo (clave = NIT).
const INV_SEP = "~|~"; // separador seguro (nunca aparece en nombres ni NITs)
function invId(name, nit) { return String(name || "").trim() + INV_SEP + String(nit || "").trim(); }
function normEmails(e) {
  let emails = Array.isArray(e && e.emails) ? e.emails.slice() : (e && e.email ? [e.email] : []);
  emails = emails.map((x) => String(x || "").trim()).filter(Boolean);
  return emails.filter((v, i) => emails.indexOf(v) === i); // sin duplicados, en orden
}
// Re-indexa por invId(name, nit); tolera el formato antiguo (clave = NIT, sin campo `nit`).
function loadDirectory() {
  const raw = readJson(directoryPath(), {});
  const out = {};
  for (const k of Object.keys(raw)) {
    const e = raw[k] || {};
    const name = (e.name || "").trim();
    const nit = (e.nit !== undefined && e.nit !== null ? String(e.nit) : String(k)).trim();
    out[invId(name, nit)] = { name, nit, emails: normEmails(e) };
  }
  return out;
}

// Guarda por (nombre + NIT). Si `emails` es undefined, conserva los actuales. `_delete` borra.
function setDirectoryEntry({ name, nit, emails, _delete }) {
  const d = loadDirectory();
  const nm = String(name || "").trim();
  const nt = String(nit || "").trim();
  if (!nm && !nt) return d;
  const id = invId(nm, nt);
  if (_delete) { delete d[id]; writeJson(directoryPath(), d); return d; }
  const cur = d[id] || { name: nm, nit: nt, emails: [] };
  const newEmails = (emails !== undefined) ? normEmails({ emails }) : cur.emails;
  d[id] = { name: nm, nit: nt, emails: newEmails };
  writeJson(directoryPath(), d);
  return d;
}

function importDirectory(entries) {
  const d = loadDirectory();
  for (const e of entries || []) {
    const nm = String(e.name || "").trim();
    const nt = String(e.nit || "").trim();
    if (!nm && !nt) continue;
    d[invId(nm, nt)] = { name: nm, nit: nt, emails: normEmails(e) };
  }
  writeJson(directoryPath(), d);
  return d;
}

// Inversionistas que vienen de fábrica (Nombre + NIT). Sin correos ni cuentas:
// esos los completa el usuario en la app. Dos pares comparten NIT a propósito.
const DEFAULT_INVESTORS = [
  ["CREDICORP CAPITAL DERECHOS ECONÓMICOS 2026", "901238753"],
  ['FONDO DE INVERSION COLECTIVA CERRADO "BTG PACTUAL CREDITO" II', "900155109"],
  ["Liquitech S.A.S", "901228343"],
  ["PATRIMONIOS AUTÓNOMOS SKANDIA SOCIEDAD FIDUCIARIA - PA LIQUITECH ALIANZA", "830057062"],
  ["PATRIMONIOS AUTONOMOS SKANDIA SOCIEDAD FIDUCIARIA S.A.", "830057062"],
  ["SEMPLI S.A.S", "900995954"],
  ["CREDICORP CAPITAL FACTORING", "900192261"],
  ['FONDO DE INVERSION COLECTIVA CERRADO "BTG PACTUAL CREDITO"', "900155109"],
  ["Tinello Capital S A S", "900884741"],
  ["BANCO DE OCCIDENTE S.A", "890300279"],
  ["VESTAS S.A.S", "900579376"],
];

// Siembra el directorio con los inversionistas de fábrica SOLO en la primera
// ejecución (cuando aún no existe directory.json). Después el usuario manda:
// no se re-siembra ni se “resucita” lo que borre.
function seedDirectoryOnce() {
  const p = directoryPath();
  if (fs.existsSync(p)) return;
  const d = {};
  for (const [name, nit] of DEFAULT_INVESTORS) {
    d[invId(name, nit)] = { name: name.trim(), nit: String(nit).trim(), emails: [] };
  }
  writeJson(p, d);
}

// Migración única: re-indexa directorio y cuentas Siigo al formato { [invId]: ... }.
function migrateStoresOnce() {
  try {
    const dRaw = readJson(directoryPath(), {});
    const dKeys = Object.keys(dRaw);
    if (dKeys.length && !dKeys.every((k) => k.indexOf(INV_SEP) !== -1)) {
      writeJson(directoryPath(), loadDirectory()); // loadDirectory ya re-indexa a invId
    }
  } catch (_) {}
  try {
    const sRaw = readJson(siigoAccountsPath(), {});
    const sKeys = Object.keys(sRaw);
    if (sKeys.length && !sKeys.every((k) => k.indexOf(INV_SEP) !== -1)) {
      const dir = loadDirectory(); // { invId: {name, nit, emails} }
      const nameByNit = {};
      for (const id of Object.keys(dir)) {
        const e = dir[id];
        if (e.nit && e.name && !nameByNit[e.nit]) nameByNit[e.nit] = e.name;
      }
      const out = {};
      for (const k of sKeys) {
        if (k.indexOf(INV_SEP) !== -1) { out[k] = sRaw[k]; continue; }
        const nit = String(k).trim();
        const name = nameByNit[nit] || "";
        out[invId(name, nit)] = Object.assign({ name, nit }, sRaw[k]);
      }
      writeJson(siigoAccountsPath(), out);
    }
  } catch (_) {}
}

// ==============================================================================
//  Integración con Siigo (comprobantes contables)
//  - Credenciales (access key) cifradas en settings.json vía safeStorage.
//  - Cuentas débito/crédito por NIT en siigo-accounts.json.
//  - Autenticación con token Bearer en caché; POST /v1/journals por inversionista.
// ==============================================================================
const SIIGO_BASE = "https://api.siigo.com";
let _siigoToken = null, _siigoTokenExp = 0;

function getSiigoConfigPublic() {
  const s = loadSettingsRaw();
  return {
    partnerId: s.siigoPartnerId || "",
    username: s.siigoUsername || "",
    hasAccessKey: !!(s.siigoAccessKeyEnc || s.siigoAccessKeyPlain),
    documentId: s.siigoDocumentId || "",
    creditAccount: s.siigoCreditAccount || "",   // cuenta crédito fija (p. ej. 11200507)
    creditNit: s.siigoCreditNit || "",           // tercero fijo de la línea crédito (sin DV)
    bankDebitAccount: s.siigoBankDebitAccount || "", // cuenta débito para abonos a crédito (banco, p. ej. 21052504)
    transferOriginAccount: s.siigoTransferOriginAccount || "", // cuenta origen (banco Liquitech) para traslados entre cuentas
    transferDestInv: s.siigoTransferDestInv || "",             // cuenta destino fija · línea Inversionistas (fondeadores)
    transferDestLiq: s.siigoTransferDestLiq || "",             // cuenta destino fija · línea Liquitech (FIC)
    transferDestLiqNit: s.siigoTransferDestLiqNit || "",       // tercero propio de la cuenta FIC (línea débito del traslado al FIC)
    devolDebit: s.siigoDevolDebit || "",                       // cuenta débito · devolución de facturas no negociadas
    devolCredit: s.siigoDevolCredit || "",                     // (legado) crédito fijo de devolución; hoy se usa el banco elegido
    banks: Array.isArray(s.siigoBanks) ? s.siigoBanks : [],    // bancos [{name, account, nit}] para la devolución
    docRcId: s.siigoDocRcId || "",                             // ID tipo documento "Recibo de caja"
    docEgresoId: s.siigoDocEgresoId || "",                     // ID tipo documento "Comprobante de egreso"
    bankNits: Array.isArray(s.siigoBankNits) ? s.siigoBankNits : [], // NITs de bancos/fuentes de fondeo: si salen como inversionista titular, se tratan como abono a crédito
  };
}
// NIT sin dígito de verificación (900.123.456-1 -> 900123456)
function nitNoDV(nit) { return String(nit || "").split("-")[0].replace(/\D/g, ""); }
function getSiigoAccessKey() {
  const s = loadSettingsRaw();
  if (s.siigoAccessKeyEnc) {
    try {
      const buf = Buffer.from(s.siigoAccessKeyEnc, "base64");
      if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf);
    } catch (_) { /* cae al plano si existe */ }
  }
  return s.siigoAccessKeyPlain || "";
}
function saveSiigoConfig({ partnerId, username, accessKey, documentId, creditAccount, creditNit, bankDebitAccount, transferOriginAccount, transferDestInv, transferDestLiq, transferDestLiqNit, devolDebit, devolCredit, banks, docRcId, docEgresoId, bankNits }) {
  const s = loadSettingsRaw();
  s.siigoPartnerId = (partnerId || "").trim();
  s.siigoUsername = (username || "").trim();
  if (documentId !== undefined) s.siigoDocumentId = String(documentId || "").trim();
  if (creditAccount !== undefined) s.siigoCreditAccount = String(creditAccount || "").trim();
  if (creditNit !== undefined) s.siigoCreditNit = nitNoDV(creditNit);
  if (bankDebitAccount !== undefined) s.siigoBankDebitAccount = String(bankDebitAccount || "").trim();
  if (transferOriginAccount !== undefined) s.siigoTransferOriginAccount = String(transferOriginAccount || "").trim();
  if (transferDestInv !== undefined) s.siigoTransferDestInv = String(transferDestInv || "").trim();
  if (transferDestLiq !== undefined) s.siigoTransferDestLiq = String(transferDestLiq || "").trim();
  if (transferDestLiqNit !== undefined) s.siigoTransferDestLiqNit = nitNoDV(transferDestLiqNit);
  if (devolDebit !== undefined) s.siigoDevolDebit = String(devolDebit || "").trim();
  if (devolCredit !== undefined) s.siigoDevolCredit = String(devolCredit || "").trim();
  if (banks !== undefined) {
    // Normaliza la lista de bancos: {name, account, nit} (nit = tercero de la línea del banco).
    s.siigoBanks = (Array.isArray(banks) ? banks : [])
      .map(b => ({ name: String((b && b.name) || "").trim(), account: String((b && b.account) || "").trim(), nit: nitNoDV((b && b.nit) || "") }))
      .filter(b => b.name || b.account || b.nit);
  }
  if (docRcId !== undefined) s.siigoDocRcId = String(docRcId || "").trim();
  if (docEgresoId !== undefined) s.siigoDocEgresoId = String(docEgresoId || "").trim();
  if (bankNits !== undefined) {
    // NITs de bancos/fuentes de fondeo (sin DV, sin duplicados ni vacíos).
    const seen = new Set();
    s.siigoBankNits = (Array.isArray(bankNits) ? bankNits : [])
      .map((n) => nitNoDV(n))
      .filter((n) => n && !seen.has(n) && seen.add(n));
  }
  if (typeof accessKey === "string" && accessKey.trim().length) {
    const k = accessKey.trim();
    delete s.siigoAccessKeyPlain;
    if (safeStorage.isEncryptionAvailable()) s.siigoAccessKeyEnc = safeStorage.encryptString(k).toString("base64");
    else { delete s.siigoAccessKeyEnc; s.siigoAccessKeyPlain = k; }
  }
  writeJson(settingsPath(), s);
  _siigoToken = null; // fuerza re-autenticación con las nuevas credenciales
  return getSiigoConfigPublic();
}

// Auto-recuerdo de bancos: añade NITs (los que aparecen como "fuente de fondeo" al procesar un
// tape) a la lista `siigoBankNits`, SIN tocar credenciales ni otros campos (a diferencia de
// saveSiigoConfig). Así, cuando el banco vuelva a venir solo como inversionista titular, se
// reconoce como abono a crédito sin configurar nada a mano. Devuelve la lista y cuántos agregó.
function learnBankNits(nits) {
  const s = loadSettingsRaw();
  const out = [];
  const seen = new Set();
  for (const n of (Array.isArray(s.siigoBankNits) ? s.siigoBankNits : [])) {
    const d = nitNoDV(n);
    if (d && !seen.has(d)) { seen.add(d); out.push(d); }
  }
  let added = 0;
  for (const n of (Array.isArray(nits) ? nits : [])) {
    const d = nitNoDV(n);
    if (d && !seen.has(d)) { seen.add(d); out.push(d); added++; }
  }
  if (added) { s.siigoBankNits = out; writeJson(settingsPath(), s); }
  return { bankNits: out, added };
}

// Cuentas contables por inversionista (Nombre + NIT): { [invId]: { name, nit, debit, credit } }
function loadSiigoAccounts() { return readJson(siigoAccountsPath(), {}); }
function setSiigoAccount({ name, nit, debit, credit, debitNit }) {
  const d = loadSiigoAccounts();
  const nm = String(name || "").trim();
  const nt = String(nit || "").trim();
  if (!nm && !nt) return d;
  const key = invId(nm, nt);
  const cur = d[key] || {};
  const entry = {
    name: nm, nit: nt,
    debit: (debit != null ? String(debit).trim() : (cur.debit || "")),
    credit: (credit != null ? String(credit).trim() : (cur.credit || "")),
    // Tercero opcional para la línea débito (override). Si va vacío, el asiento usa el NIT del inversionista.
    debitNit: (debitNit != null ? nitNoDV(debitNit) : (cur.debitNit || "")),
  };
  if (!entry.debit && !entry.credit && !entry.debitNit) delete d[key];
  else d[key] = entry;
  writeJson(siigoAccountsPath(), d);
  return d;
}

async function siigoAuth() {
  const s = loadSettingsRaw();
  const username = s.siigoUsername, accessKey = getSiigoAccessKey(), partnerId = s.siigoPartnerId;
  if (!username || !accessKey || !partnerId) {
    throw new Error("Falta configurar usuario API, access key o Partner-Id de Siigo.");
  }
  if (_siigoToken && Date.now() < _siigoTokenExp - 60000) return _siigoToken;
  const res = await fetch(SIIGO_BASE + "/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Partner-Id": partnerId },
    body: JSON.stringify({ username, access_key: accessKey }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error("Autenticación Siigo falló (HTTP " + res.status + "): " +
      (data.Errors ? JSON.stringify(data.Errors) : (data.message || res.statusText || "sin detalle")));
  }
  _siigoToken = data.access_token;
  _siigoTokenExp = Date.now() + ((data.expires_in || 86400) * 1000);
  return _siigoToken;
}
async function siigoFetch(pathname, options = {}) {
  const s = loadSettingsRaw();
  const token = await siigoAuth();
  const res = await fetch(SIIGO_BASE + pathname, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + token,
      "Partner-Id": s.siigoPartnerId,
      ...(options.headers || {}),
    },
  });
  const raw = await res.text();
  let data; try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { raw }; }
  return { ok: res.ok, status: res.status, data };
}
function siigoErr(r) {
  const d = r && r.data;
  const detail = d && (d.Errors || d.errors || d.message || d.raw || d);
  return "HTTP " + (r ? r.status : "?") + ": " + (typeof detail === "string" ? detail : JSON.stringify(detail));
}

// ---- IPC -----------------------------------------------------------------------
ipcMain.handle("settings:get", () => getSettingsPublic());
ipcMain.handle("settings:save", (_e, payload) => saveSettings(payload || {}));

ipcMain.handle("mail:verify", async () => {
  try {
    const t = makeTransport();
    await t.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle("mail:send", async (_e, { to, subject, body, filename, contentBase64 }) => {
  try {
    const s = loadSettingsRaw();
    // Defensa en profundidad: validar los destinatarios también aquí (no solo en el
    // renderer). Descarta cualquier cosa que no sea un correo válido y bloquea CRLF /
    // corchetes / comillas que podrían usarse para inyectar cabeceras SMTP.
    const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
    const recipients = (Array.isArray(to) ? to : [to])
      .filter((x) => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => EMAIL_RE.test(x));
    if (!recipients.length) return { ok: false, error: "Destinatario de correo inválido." };
    // El asunto va en una cabecera: sin saltos de línea.
    const safeSubject = String(subject || "").replace(/[\r\n]+/g, " ").trim();
    const t = makeTransport();
    const from = s.fromName ? `"${s.fromName}" <${s.fromEmail}>` : s.fromEmail;
    const attachments = filename && contentBase64
      ? [{ filename, content: Buffer.from(contentBase64, "base64") }]
      : [];

    const sig = (s.signatureHtml || "").trim();
    const mail = { from, to: recipients, subject: safeSubject, attachments };
    if (sig) {
      let sigHtml = sig;
      if (s.signatureLogo) {
        // Logo incrustado (inline) via Content-ID: no depende de imágenes externas.
        const cid = "sig-logo";
        attachments.push({
          filename: "logo",
          content: Buffer.from(s.signatureLogo, "base64"),
          contentType: s.signatureLogoType || "image/png",
          cid,
        });
        const img = '<img src="cid:' + cid + '" alt="logo" style="max-height:72px;border:0;display:block">';
        sigHtml = sigHtml.includes("{{logo}}") ? sigHtml.replace(/\{\{logo\}\}/g, img) : (img + "<br>" + sigHtml);
      }
      // Iconos de contacto incrustados (inline) si la firma los referencia.
      for (const n of SIG_ICON_NAMES) {
        const cid = "sig-" + n;
        if (sigHtml.includes("cid:" + cid)) {
          try {
            attachments.push({
              filename: n + ".png",
              content: fs.readFileSync(path.join(SIG_ASSET_DIR, n + ".png")),
              contentType: "image/png",
              cid,
            });
          } catch (_) { /* icono ausente */ }
        }
      }
      mail.html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1D1D1B;line-height:1.5">'
        + textToHtml(body) + "<br><br>" + sigHtml + "</div>";
      const plainSig = sig.replace(/\{\{logo\}\}/g, "").replace(/<br\s*\/?>(?=\s*<br)?/gi, "\n").replace(/<[^>]+>/g, "").replace(/\n{3,}/g, "\n\n").trim();
      mail.text = body + (plainSig ? "\n\n" + plainSig : "");
    } else {
      mail.text = body;
    }
    const info = await t.sendMail(mail);
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle("dir:get", () => loadDirectory());
ipcMain.handle("dir:setEntry", (_e, payload) => setDirectoryEntry(payload || {}));
ipcMain.handle("dir:import", (_e, entries) => importDirectory(entries));

// ---- Siigo ----
ipcMain.handle("siigo:getConfig", () => getSiigoConfigPublic());
ipcMain.handle("siigo:saveConfig", (_e, payload) => saveSiigoConfig(payload || {}));
ipcMain.handle("siigo:learnBankNits", (_e, nits) => learnBankNits(nits));
ipcMain.handle("siigo:verify", async () => {
  try { await siigoAuth(); return { ok: true }; }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle("siigo:getDocumentTypes", async (_e, type) => {
  try {
    // Tipos en Siigo: CC (comprobante contable), RC (recibo de caja), RP (recibo de pago/egreso), FV, NC, FC…
    const t = String(type || "CC").toUpperCase().replace(/[^A-Z]/g, "") || "CC";
    const r = await siigoFetch("/v1/document-types?type=" + t);
    if (!r.ok) return { ok: false, error: siigoErr(r) };
    const list = Array.isArray(r.data) ? r.data : (r.data.results || []);
    return { ok: true, types: list.map(dt => ({ id: dt.id, code: dt.code, name: dt.name })) };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle("siigo:getAccounts", () => loadSiigoAccounts());
ipcMain.handle("siigo:setAccount", (_e, payload) => setSiigoAccount(payload || {}));
ipcMain.handle("siigo:createJournal", async (_e, p) => {
  try {
    const s = loadSettingsRaw();
    const p2 = p || {};
    const docId = p2.documentId || s.siigoDocumentId;
    if (!docId) return { ok: false, error: "Falta el tipo de comprobante (configúralo en Siigo)." };

    const md0 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(p2.date || ""));
    const fechaTxt0 = md0 ? (Number(md0[3]) + "/" + md0[2] + "/" + md0[1]) : String(p2.date || "");
    const trunc100 = (t) => (t.length > 100 ? t.slice(0, 100) : t);

    // ---- Modo BANCO (abono a crédito financiero): crédito total + un débito por obligación ----
    if (p2.mode === "bank") {
      const creditAccount = String(p2.creditAccount || s.siigoCreditAccount || "").trim();
      const creditNit = nitNoDV(p2.creditNit || s.siigoCreditNit || "");
      const debitAccount = String(p2.bankDebitAccount || s.siigoBankDebitAccount || "").trim();
      const fuenteNit = nitNoDV(p2.fuenteNit || "");
      const fuente = p2.fuenteName || "";
      const lines = (Array.isArray(p2.lines) ? p2.lines : [])
        .map((l) => ({ obligacion: String(l.obligacion || "").trim(), value: Number(l.value) || 0 }))
        .filter((l) => l.value > 0);
      if (!creditAccount || !creditNit) return { ok: false, error: "Falta la cuenta/tercero de crédito fijos (configúralos en Siigo)." };
      if (!debitAccount) return { ok: false, error: "Falta la cuenta débito para abonos a crédito (configúrala en Siigo)." };
      if (!fuenteNit) return { ok: false, error: "Falta el NIT de la fuente de fondeo." };
      if (!lines.length) return { ok: false, error: "No hay obligaciones con monto para registrar." };
      if (!p2.date) return { ok: false, error: "Falta la fecha del comprobante." };
      let total = 0; for (const l of lines) total += l.value;
      if (!(total > 0)) return { ok: false, error: "El total debe ser mayor que cero." };
      const numbers = lines.map((l) => l.obligacion).filter(Boolean).join("-");
      const creditDesc = trunc100("Abono a crédito financiero " + fuente + " No. " + numbers);
      const items = [
        { account: { code: creditAccount, movement: "Credit" }, value: total, description: creditDesc, customer: { identification: creditNit, branch_office: 0 } },
        ...lines.map((l) => ({
          account: { code: debitAccount, movement: "Debit" }, value: l.value,
          description: trunc100("Abono a crédito financiero " + fuente + " No. " + l.obligacion),
          customer: { identification: fuenteNit, branch_office: 0 },
        })),
      ];
      const payloadB = { document: { id: Number(docId) }, date: p2.date, items, observations: creditDesc };
      const rb = await siigoFetch("/v1/journals", { method: "POST", body: JSON.stringify(payloadB) });
      if (!rb.ok) return { ok: false, error: siigoErr(rb) };
      const db = rb.data || {};
      return { ok: true, id: db.id, number: db.number || db.name || (db.document && db.document.number) || db.id };
    }

    // ---- Modo DEVOLUCIÓN de facturas no negociadas: un comprobante por factura ----
    //   Débito / Crédito con cuentas fijas de devolución · tercero = NIT ingresado a mano.
    if (p2.mode === "devolucion") {
      const debitAccount = String(p2.debitAccount || s.siigoDevolDebit || "").trim();
      const creditAccount = String(p2.creditAccount || s.siigoDevolCredit || "").trim();
      const nit = nitNoDV(p2.nit || "");
      const v = Number(p2.value) || 0;
      if (!debitAccount || !creditAccount) return { ok: false, error: "Faltan las cuentas de devolución (configúralas en Siigo)." };
      if (!nit) return { ok: false, error: "Falta el NIT del tercero de la devolución." };
      if (!(v > 0)) return { ok: false, error: "El monto debe ser mayor que cero." };
      if (!p2.date) return { ok: false, error: "Falta la fecha del comprobante." };
      const descBaseD = p2.description ? String(p2.description) : "Devolución factura no negociada";
      const descD = trunc100(descBaseD + " (" + fechaTxt0 + ")");
      const itemsD = [
        { account: { code: debitAccount, movement: "Debit" }, value: v, description: descD, customer: { identification: nit, branch_office: 0 } },
        { account: { code: creditAccount, movement: "Credit" }, value: v, description: descD, customer: { identification: nit, branch_office: 0 } },
      ];
      const payloadD = { document: { id: Number(docId) }, date: p2.date, items: itemsD, observations: descD };
      const rd = await siigoFetch("/v1/journals", { method: "POST", body: JSON.stringify(payloadD) });
      if (!rd.ok) return { ok: false, error: siigoErr(rd) };
      const dd = rd.data || {};
      return { ok: true, id: dd.id, number: dd.number || dd.name || (dd.document && dd.document.number) || dd.id };
    }

    // ---- Modo TRASLADO entre cuentas: un comprobante por beneficiario ----
    //   Débito = cuenta destino (del beneficiario) · Crédito = cuenta origen (banco Liquitech, fija).
    //   Es una contabilización independiente de las restituciones al inversionista.
    if (p2.mode === "transfer") {
      const originAccount = String(p2.originAccount || s.siigoTransferOriginAccount || "").trim();
      const destAccount = String(p2.destAccount || "").trim();
      const benNit = nitNoDV(p2.nit || "");              // tercero de la línea crédito (origen)
      const debitNit = nitNoDV(p2.debitNit || "") || benNit; // tercero de la línea débito (destino); FIC usa el suyo
      const benName = String(p2.name || "").trim();
      const v = Number(p2.value) || 0;
      if (!destAccount) return { ok: false, error: "Falta la cuenta destino del beneficiario." };
      if (!originAccount) return { ok: false, error: "Falta la cuenta origen del traslado (configúrala en Siigo)." };
      if (!benNit) return { ok: false, error: "Falta el NIT del beneficiario." };
      if (!(v > 0)) return { ok: false, error: "El monto debe ser mayor que cero." };
      if (!p2.date) return { ok: false, error: "Falta la fecha del comprobante." };
      const descBaseT = p2.description ? String(p2.description) : ("Traslado entre cuentas " + benName);
      const descT = trunc100(descBaseT + " (" + fechaTxt0 + ")");
      const itemsT = [
        { account: { code: destAccount, movement: "Debit" }, value: v, description: descT, customer: { identification: debitNit, branch_office: 0 } },
        { account: { code: originAccount, movement: "Credit" }, value: v, description: descT, customer: { identification: benNit, branch_office: 0 } },
      ];
      const payloadT = { document: { id: Number(docId) }, date: p2.date, items: itemsT, observations: descT };
      const rt = await siigoFetch("/v1/journals", { method: "POST", body: JSON.stringify(payloadT) });
      if (!rt.ok) return { ok: false, error: siigoErr(rt) };
      const dt = rt.data || {};
      return { ok: true, id: dt.id, number: dt.number || dt.name || (dt.document && dt.document.number) || dt.id };
    }

    // Débito = cuenta del inversionista + NIT del inversionista (sin dígito de verificación).
    // Crédito = cuenta y tercero FIJOS (globales, configurados en la pantalla de Siigo).
    const debitAccount  = String(p2.debit || "").trim();
    const creditAccount = String(p2.creditAccount || s.siigoCreditAccount || "").trim();
    const creditNit     = nitNoDV(p2.creditNit || s.siigoCreditNit || "");
    // Tercero de la línea débito: override por inversionista (p2.debitNit) o, si no hay, su propio NIT.
    const investorNit   = nitNoDV(p2.debitNit || p2.nit || "");
    if (!debitAccount) return { ok: false, error: "Falta la cuenta débito de este inversionista (configúrala en el directorio)." };
    if (!creditAccount) return { ok: false, error: "Falta la cuenta crédito fija (configúrala en la pantalla de Siigo)." };
    if (!creditNit) return { ok: false, error: "Falta el tercero de la línea crédito (configúralo en la pantalla de Siigo)." };

    const v = Number(p2.value);
    if (!(v > 0)) return { ok: false, error: "El monto debe ser mayor que cero." };
    if (!p2.date) return { ok: false, error: "Falta la fecha del comprobante." };

    // Fecha para la descripción: D/MM/YYYY (p. ej. 3/08/2026)
    const md = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(p2.date));
    const fechaTxt = md ? (Number(md[3]) + "/" + md[2] + "/" + md[1]) : String(p2.date);
    let desc = "Restitución de cartera recaudada " + (p2.name || "") + " Instrucción (" + fechaTxt + ")";
    if (desc.length > 100) desc = desc.slice(0, 100);

    const payload = {
      document: { id: Number(docId) },
      date: p2.date,
      items: [
        { account: { code: debitAccount, movement: "Debit" }, value: v, description: desc,
          customer: { identification: investorNit || creditNit, branch_office: 0 } },
        { account: { code: creditAccount, movement: "Credit" }, value: v, description: desc,
          customer: { identification: creditNit, branch_office: 0 } },
      ],
      observations: desc,
    };
    const r = await siigoFetch("/v1/journals", { method: "POST", body: JSON.stringify(payload) });
    if (!r.ok) return { ok: false, error: siigoErr(r) };
    const d = r.data || {};
    return { ok: true, id: d.id, number: d.number || d.name || (d.document && d.document.number) || d.id };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});

// Lista blanca de dominios que la app puede abrir en el navegador del sistema. Cualquier
// otra URL se bloquea: así ni un enlace manipulado puede usarse para sacar datos a un sitio
// externo (el renderer nunca pasa datos del tape a openExternal; esto es defensa en profundidad).
const EXTERNAL_LINK_ALLOWLIST = ["liquitech.co", "siigo.com", "google.com", "support.google.com"];
function isAllowedExternal(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    return EXTERNAL_LINK_ALLOWLIST.some((d) => host === d || host.endsWith("." + d));
  } catch (_) { return false; }
}

ipcMain.handle("shell:openExternal", (_e, url) => {
  if (isAllowedExternal(url)) shell.openExternal(url);
});

// ---- Ventana -------------------------------------------------------------------
function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "Instrucciones a Inversionistas",
    icon: path.join(__dirname, "..", "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,                    // el renderer corre aislado (preload solo usa ipcRenderer)
      webviewTag: false,                // sin <webview> (no cargar contenido remoto embebido)
      allowRunningInsecureContent: false,
      spellcheck: false,                // evita que Electron descargue diccionarios desde un CDN de Google
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));

  // Endurecimiento: la app solo debe mostrar su propio archivo local.
  // No abrir ventanas nuevas dentro de la app; los enlaces http(s) van al
  // navegador del sistema. Y no permitir navegar fuera del archivo local.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternal(url)) shell.openExternal(url); // solo dominios de la lista blanca
    return { action: "deny" };                          // nunca abrir ventanas dentro de la app
  });
  // No permitir salir del archivo local, ni por navegación ni por redirección.
  const blockNav = (e, url) => { if (!String(url).startsWith("file://")) e.preventDefault(); };
  win.webContents.on("will-navigate", blockNav);
  win.webContents.on("will-redirect", blockNav);
}

app.whenReady().then(() => {
  try { seedDirectoryOnce(); } catch (_) {}
  try { seedSettingsOnce(); } catch (_) {}
  try { migrateStoresOnce(); } catch (_) {}
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
