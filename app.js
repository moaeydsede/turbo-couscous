import { auth, db, storage, ADMIN_UID } from "./firebase.js";
import {
  onAuthStateChanged, signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";

import {
  collection, doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc,
  query, where, orderBy, limit, onSnapshot,
  serverTimestamp, runTransaction, writeBatch
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-firestore.js";

import {
  ref as sRef, uploadBytes, getDownloadURL
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-storage.js";

/* =========================
   Utilities
========================= */
const $ = (id) => document.getElementById(id);
const fmt = new Intl.NumberFormat("ar-EG", { maximumFractionDigits: 2 });
const todayISO = () => new Date().toISOString().slice(0,10);
const yOf = (iso) => (iso||todayISO()).slice(0,4);

function toast(msg){
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(()=>t.classList.add("hidden"), 2600);
}

function setTheme(mode){
  // mode: "auto" | "light" | "dark"
  if(mode === "auto"){
    document.documentElement.removeAttribute("data-theme");
  }else{
    document.documentElement.setAttribute("data-theme", mode);
  }
  localStorage.setItem("themeMode", mode);
}
function initTheme(){
  const saved = localStorage.getItem("themeMode") || "auto";
  setTheme(saved);
}
function toggleTheme(){
  const cur = localStorage.getItem("themeMode") || "auto";
  const next = cur === "auto" ? "dark" : cur === "dark" ? "light" : "auto";
  setTheme(next);
  toast(next === "auto" ? "الوضع التلقائي" : next === "dark" ? "دارك" : "فاتح");
}

function showView(name){
  const views = ["Login","Dashboard","Cashboxes","Statement","Cheques","Report","Settings"];
  for(const v of views){
    $("view"+v).classList.add("hidden");
  }
  $("view"+name).classList.remove("hidden");
}

function openDrawer(){
  $("drawer").classList.add("open");
  $("drawer").setAttribute("aria-hidden","false");
}
function closeDrawer(){
  $("drawer").classList.remove("open");
  $("drawer").setAttribute("aria-hidden","true");
}

/* =========================
   PWA
========================= */
async function initPWA(){
  if("serviceWorker" in navigator){
    try{
      await navigator.serviceWorker.register("./sw.js");
    }catch(e){
      console.warn("SW register failed", e);
    }
  }
}

/* =========================
   State
========================= */
let currentUser = null;
let currentRole = "viewer"; // admin | viewer
let unsubCashboxes = null;
let unsubCheques = null;
let cashboxesCache = [];
let chequesCache = [];
let currentCashbox = null; // {id, data}
let txCache = [];
let activeChequeTab = "pending";

/* =========================
   Firestore helpers
========================= */
function isAdmin(){ return currentRole === "admin"; }

async function ensureUserDoc(user){
  const uref = doc(db, "users", user.uid);
  const snap = await getDoc(uref);
  if(!snap.exists()){
    const role = user.uid === ADMIN_UID ? "admin" : "viewer";
    await setDoc(uref, {
      email: user.email || "",
      role,
      createdAt: serverTimestamp()
    }, { merge:true });
  }else{
    // ensure admin if matches
    if(user.uid === ADMIN_UID && snap.data().role !== "admin"){
      await updateDoc(uref, { role: "admin" });
    }
  }
  const fresh = await getDoc(uref);
  return fresh.data().role || (user.uid===ADMIN_UID ? "admin":"viewer");
}

function cashboxRef(id){ return doc(db, "cashboxes", id); }
function txColRef(cashboxId){ return collection(db, "cashboxes", cashboxId, "transactions"); }
function countersRef(cashboxId, year){ return doc(db, "cashboxes", cashboxId, "meta", `counters_${year}`); }

async function nextVoucher(cashboxId, isoDate, type){ // type "RC" or "PY"
  const year = yOf(isoDate);
  const cref = countersRef(cashboxId, year);
  return await runTransaction(db, async (tx) => {
    const snap = await tx.get(cref);
    const base = snap.exists() ? snap.data() : { rc:0, py:0 };
    let n;
    if(type === "RC"){ n = (base.rc||0) + 1; tx.set(cref, { rc:n, py: base.py||0 }, { merge:true }); }
    else { n = (base.py||0) + 1; tx.set(cref, { py:n, rc: base.rc||0 }, { merge:true }); }
    const padded = String(n).padStart(6,"0");
    return `${type}-${year}-${padded}`;
  });
}

function money(v){ return fmt.format(Number(v||0)); }

function sumTx(rows){
  let tin=0, tout=0;
  for(const r of rows){
    if(r.status === "void") continue;
    if(r.kind === "IN") tin += Number(r.amount||0);
    if(r.kind === "OUT") tout += Number(r.amount||0);
  }
  return { tin, tout, net: tin - tout };
}

function parseNum(x){
  const n = Number(String(x).replace(/,/g,"").trim());
  return Number.isFinite(n) ? n : 0;
}

/* =========================
   UI renderers
========================= */
function applyRoleUI(){
  document.querySelectorAll(".adminOnly").forEach(el=>{
    if(isAdmin()) el.classList.remove("hidden");
    else el.classList.add("hidden");
  });
  $("userRole").textContent = isAdmin() ? "Admin" : "Viewer";
}

function renderCashboxes(){
  const list = $("cashboxList");
  list.innerHTML = "";
  if(!cashboxesCache.length){
    list.innerHTML = `<div class="card"><div class="muted">لا يوجد صناديق بعد.</div></div>`;
    return;
  }
  for(const cb of cashboxesCache){
    const d = cb.data;
    const el = document.createElement("div");
    el.className="boxCard";
    const bal = Number(d.balance||0);
    el.innerHTML = `
      <div class="boxName">${escapeHtml(d.name||"—")}</div>
      <div class="boxBal">${money(bal)}</div>
      <div class="boxMeta">افتتاحي: ${money(d.openingBalance||0)} • آخر حركة: ${d.lastTxAt?.slice?.(0,10) || "—"}</div>
    `;
    el.onclick = ()=> openStatement(cb.id);
    list.appendChild(el);
  }
}

function renderDashboard(){
  const wrap = $("dashBoxes");
  wrap.innerHTML = "";
  let total = 0;
  for(const cb of cashboxesCache){ total += Number(cb.data.balance||0); }
  $("statTotalBalance").textContent = money(total);
  $("statBoxCount").textContent = String(cashboxesCache.length);

  const due = countDueCheques();
  $("statDueCheques").textContent = String(due);

  for(const cb of cashboxesCache){
    const d = cb.data;
    const bal = Number(d.balance||0);
    const el = document.createElement("div");
    el.className="boxCard";
    el.innerHTML = `
      <div class="boxName">${escapeHtml(d.name||"—")}</div>
      <div class="boxBal">${money(bal)}</div>
      <div class="boxMeta">اضغط لفتح كشف الحساب</div>
    `;
    el.onclick = ()=> openStatement(cb.id);
    wrap.appendChild(el);
  }
}

function renderBalancesReport(){
  const rows = cashboxesCache.map((cb, i)=>({
    no: i+1,
    name: cb.data.name || "",
    opening: Number(cb.data.openingBalance||0),
    inYear: Number(cb.data.totalInYear||0),
    outYear: Number(cb.data.totalOutYear||0),
    balance: Number(cb.data.balance||0)
  }));
  let sumOpen=0,sumIn=0,sumOut=0,sumBal=0;
  for(const r of rows){ sumOpen+=r.opening; sumIn+=r.inYear; sumOut+=r.outYear; sumBal+=r.balance; }

  const html = `
  <table>
    <thead>
      <tr>
        <th>مسلسل</th><th>اسم الصندوق</th>
        <th>رصيد افتتاحي</th><th>مجموع المقبوضات (السنة)</th><th>مجموع المدفوعات (السنة)</th><th>الرصيد الحالي</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map(r=>`
        <tr>
          <td class="num">${r.no}</td>
          <td>${escapeHtml(r.name)}</td>
          <td class="num">${money(r.opening)}</td>
          <td class="num">${money(r.inYear)}</td>
          <td class="num">${money(r.outYear)}</td>
          <td class="num">${money(r.balance)}</td>
        </tr>
      `).join("")}
    </tbody>
    <tfoot>
      <tr>
        <th colspan="2">الإجمالي</th>
        <th class="num">${money(sumOpen)}</th>
        <th class="num">${money(sumIn)}</th>
        <th class="num">${money(sumOut)}</th>
        <th class="num">${money(sumBal)}</th>
      </tr>
    </tfoot>
  </table>`;
  $("balancesTable").innerHTML = html;
}

function renderStatement(){
  if(!currentCashbox) return;
  const cb = currentCashbox;
  $("stmtTitle").textContent = `كشف حساب: ${cb.data.name||"—"}`;
  $("stmtSub").textContent = `الرصيد الحالي: ${money(cb.data.balance||0)}`;

  const from = $("fromDate").value || "";
  const to = $("toDate").value || "";

  // txCache already filtered and sorted
  const rows = txCache;

  // opening balance for period = openingBalance + net(before from)
  const openingBalance = Number(cb.data.openingBalance||0);
  const netBefore = window.__netBeforeFrom || 0;
  const opening = openingBalance + netBefore;

  const { tin, tout } = sumTx(rows);

  // running balance
  let run = opening;
  const body = rows.map((r, idx)=>{
    if(r.status === "void") return "";
    const receipt = r.kind === "IN" ? Number(r.amount||0) : 0;
    const payment = r.kind === "OUT" ? Number(r.amount||0) : 0;
    run = run + receipt - payment;
    return `
      <tr>
        <td class="num">${idx+1}</td>
        <td class="num">${escapeHtml(r.date||"")}</td>
        <td class="num">${escapeHtml(r.voucher||"")}</td>
        <td>${escapeHtml(r.account||"")}</td>
        <td>${escapeHtml(r.note||"")}</td>
        <td class="num">${receipt?money(receipt):""}</td>
        <td class="num">${payment?money(payment):""}</td>
        <td class="num">${money(run)}</td>
        <td>
          ${isAdmin()?`<div class="rowActions">
            <button class="btn" data-void="${r.id}">إلغاء</button>
          </div>`:""}
        </td>
      </tr>`;
  }).join("");

  const closing = opening + (tin - tout);

  $("sumOpening").textContent = money(opening);
  $("sumIn").textContent = money(tin);
  $("sumOut").textContent = money(tout);
  $("sumClosing").textContent = money(closing);

  $("txList").innerHTML = `
  <table>
    <thead>
      <tr>
        <th>مسلسل</th><th>التاريخ</th><th>رقم السند</th><th>الحساب</th><th>البيان</th>
        <th>مقبوضات</th><th>مدفوعات</th><th>الرصيد</th><th>إجراء</th>
      </tr>
    </thead>
    <tbody>${body || ""}</tbody>
    <tfoot>
      <tr>
        <th colspan="5">الإجمالي</th>
        <th class="num">${money(tin)}</th>
        <th class="num">${money(tout)}</th>
        <th class="num">${money(closing)}</th>
        <th></th>
      </tr>
    </tfoot>
  </table>`;

  // bind void
  if(isAdmin()){
    document.querySelectorAll("[data-void]").forEach(btn=>{
      btn.onclick = ()=> voidTx(btn.getAttribute("data-void"));
    });
  }
}

function renderCheques(){
  const list = $("chequeList");
  list.innerHTML = "";
  const now = new Date();
  const today = todayISO();

  let rows = chequesCache.filter(c=> c.data.status !== "archived");
  if(activeChequeTab === "pending"){
    rows = rows.filter(c=> c.data.status === "pending");
  }else if(activeChequeTab === "collected"){
    rows = rows.filter(c=> c.data.status === "collected");
  }else{
    // due/overdue
    rows = rows.filter(c=> c.data.status === "pending" && (c.data.dueDate||"") <= today);
  }

  if(!rows.length){
    list.innerHTML = `<div class="card"><div class="muted">لا يوجد شيكات هنا.</div></div>`;
    return;
  }

  for(const c of rows){
    const d = c.data;
    const due = d.dueDate || "";
    const diffDays = due ? Math.floor((new Date(due+"T00:00:00") - new Date(today+"T00:00:00"))/86400000) : 0;
    const label = due ? (diffDays >= 0 ? `متبقي ${diffDays} يوم` : `متأخر ${Math.abs(diffDays)} يوم`) : "—";
    const cbName = cashboxesCache.find(x=>x.id===d.cashboxId)?.data?.name || "—";

    const el = document.createElement("div");
    el.className = "card";
    el.innerHTML = `
      <div style="display:flex; justify-content:space-between; gap:10px; align-items:flex-start;">
        <div>
          <div style="font-weight:900">شيك رقم: ${escapeHtml(d.chequeNo||"—")}</div>
          <div class="muted small">الصندوق: ${escapeHtml(cbName)} • القيمة: <b>${money(d.amount||0)}</b></div>
        </div>
        <div class="chip">${escapeHtml(label)}</div>
      </div>
      <div class="chequeMeta">
        <div class="chip">استلام: ${escapeHtml(d.receivedDate||"—")}</div>
        <div class="chip">استحقاق: ${escapeHtml(d.dueDate||"—")}</div>
        <div class="chip">حالة: ${escapeHtml(d.status||"—")}</div>
      </div>
      ${d.imageUrl?`<img class="chequeImg" src="${escapeAttr(d.imageUrl)}" alt="cheque" />`:""}
      <div style="display:flex; gap:10px; margin-top:10px; flex-wrap:wrap">
        ${isAdmin() && d.status==="pending" ? `<button class="btn primary" data-collect="${c.id}">تم الاستلام/التحصيل</button>` : ""}
      </div>
    `;
    list.appendChild(el);
  }
  if(isAdmin()){
    document.querySelectorAll("[data-collect]").forEach(btn=>{
      btn.onclick = ()=> collectCheque(btn.getAttribute("data-collect"));
    });
  }
}

function escapeHtml(s){ return String(s||"").replace(/[&<>"']/g, m=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;" }[m])); }
function escapeAttr(s){ return escapeHtml(s).replace(/"/g,"&quot;"); }

/* =========================
   Data subscriptions
========================= */
function subCashboxes(){
  if(unsubCashboxes) unsubCashboxes();
  const qy = query(collection(db, "cashboxes"), where("isActive","==", true));
  unsubCashboxes = onSnapshot(qy, (snap)=>{
    cashboxesCache = snap.docs.map(d=>({ id:d.id, data:d.data() })).sort((a,b)=> (a.data.name||"").localeCompare(b.data.name||""));
    renderDashboard();
    renderCashboxes();
    renderBalancesReport();
  });
}

function subCheques(){
  if(unsubCheques) unsubCheques();
  const qy = query(collection(db, "cheques"));
  unsubCheques = onSnapshot(qy, (snap)=>{
    chequesCache = snap.docs.map(d=>({ id:d.id, data:d.data() }));
    updateChequeBadge();
    renderCheques();
    maybeNotifyDueCheques();
  });
}

function updateChequeBadge(){
  const due = countDueCheques();
  const b = $("chequeBadge");
  if(due>0){
    b.textContent = String(due);
    b.classList.remove("hidden");
  }else{
    b.classList.add("hidden");
  }
}

function countDueCheques(){
  const today = todayISO();
  return chequesCache.filter(c=> c.data.status==="pending" && (c.data.dueDate||"") <= today).length;
}

/* =========================
   Statement load
========================= */
async function openStatement(cashboxId){
  closeDrawer();
  const snap = await getDoc(cashboxRef(cashboxId));
  if(!snap.exists()) return toast("الصندوق غير موجود");
  currentCashbox = { id: cashboxId, data: snap.data() };
  currentCashbox.data.name = currentCashbox.data.name || "—";

  // default dates = current month
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  const last = new Date(now.getFullYear(), now.getMonth()+1, 0);
  $("fromDate").value = first.toISOString().slice(0,10);
  $("toDate").value = last.toISOString().slice(0,10);

  showView("Statement");
  await loadStatement();
}

async function loadStatement(){
  if(!currentCashbox) return;
  const cbId = currentCashbox.id;
  const from = $("fromDate").value || "";
  const to = $("toDate").value || "";

  if(!from || !to) return toast("اختر الفترة");
  if(from > to) return toast("تاريخ (من) أكبر من (إلى)");

  // get net before from (active tx only)
  let netBefore = 0;
  // Simple approach: query all tx before from, but Firestore needs composite indexes for date; keep small and orderBy date.
  const qBefore = query(txColRef(cbId), where("date","<", from), where("status","==","active"));
  const snapBefore = await getDocs(qBefore);
  snapBefore.forEach(d=>{
    const r = d.data();
    if(r.kind==="IN") netBefore += Number(r.amount||0);
    if(r.kind==="OUT") netBefore -= Number(r.amount||0);
  });
  window.__netBeforeFrom = netBefore;

  const qInRange = query(
    txColRef(cbId),
    where("date", ">=", from),
    where("date", "<=", to),
    where("status","==","active"),
    orderBy("date","asc"),
    orderBy("createdAt","asc")
  );
  const snap = await getDocs(qInRange);
  txCache = snap.docs.map(d=>({ id:d.id, ...d.data() }));
  renderStatement();
}

/* =========================
   Modals
========================= */
function openModal(title, bodyHtml){
  $("modalTitle").textContent = title;
  $("modalBody").innerHTML = bodyHtml;
  $("modal").classList.remove("hidden");
}
function closeModal(){
  $("modal").classList.add("hidden");
  $("modalBody").innerHTML = "";
}

function openAddCashbox(){
  openModal("إضافة صندوق", `
    <div class="label">اسم الصندوق</div>
    <input id="mName" class="input" placeholder="مثال: صندوق المعمل" />
    <div class="label">الرصيد الافتتاحي</div>
    <input id="mOpen" class="input" inputmode="decimal" placeholder="0" />
    <button id="mSave" class="btn primary" style="margin-top:12px; width:100%">حفظ</button>
    <div class="muted small" style="margin-top:10px">سيتم تعيين الرصيد الحالي = الرصيد الافتتاحي</div>
  `);
  $("mSave").onclick = async ()=>{
    const name = $("mName").value.trim();
    const opening = parseNum($("mOpen").value);
    if(!name) return toast("اكتب اسم الصندوق");
    await addDoc(collection(db,"cashboxes"), {
      name,
      openingBalance: opening,
      balance: opening,
      totalInYear: 0,
      totalOutYear: 0,
      lastTxAt: null,
      isActive: true,
      createdAt: serverTimestamp(),
      createdBy: currentUser.uid
    });
    toast("تم إضافة الصندوق");
    closeModal();
  };
}

function openAddTx(){
  const cbName = currentCashbox?.data?.name || "—";
  openModal("إضافة عملية", `
    <div class="muted small">الصندوق: <b>${escapeHtml(cbName)}</b></div>
    <div class="label">التاريخ</div>
    <input id="tDate" class="input" type="date" value="${todayISO()}" />
    <div class="label">الحساب (الطرف) *</div>
    <input id="tAccount" class="input" placeholder="مثال: أحمد / مورد / بنك..." />
    <div class="label">مقبوضات</div>
    <input id="tIn" class="input" inputmode="decimal" placeholder="0" />
    <div class="label">مدفوعات</div>
    <input id="tOut" class="input" inputmode="decimal" placeholder="0" />
    <div class="label">البيان (اختياري)</div>
    <input id="tNote" class="input" placeholder="..." />
    <button id="tSave" class="btn primary" style="margin-top:12px; width:100%">حفظ</button>
    <div class="muted small" style="margin-top:10px">رقم السند يُولد تلقائيًا حسب الصندوق والنوع والسنة.</div>
  `);
  $("tSave").onclick = async ()=>{
    const date = $("tDate").value;
    const account = $("tAccount").value.trim();
    const note = $("tNote").value.trim();
    const rin = parseNum($("tIn").value);
    const rout = parseNum($("tOut").value);
    if(!date) return toast("اختر التاريخ");
    if(!account) return toast("اكتب الطرف");
    if((rin>0 && rout>0) || (rin<=0 && rout<=0)) return toast("ضع مبلغ في مقبوضات أو مدفوعات فقط");
    const kind = rin>0 ? "IN":"OUT";
    const amount = rin>0 ? rin : rout;
    await createTransaction(currentCashbox.id, { date, account, note, kind, amount });
    toast("تمت الإضافة");
    closeModal();
    await loadStatement();
  };
}

async function createTransaction(cashboxId, { date, account, note, kind, amount, ref=null }){
  // Generate voucher per cashbox per year per kind
  const prefix = kind === "IN" ? "RC" : "PY";
  const voucher = await nextVoucher(cashboxId, date, prefix);

  // Apply to cashbox aggregates atomically
  const cbRef = cashboxRef(cashboxId);
  const txRef = txColRef(cashboxId);

  await runTransaction(db, async (t)=>{
    const cbSnap = await t.get(cbRef);
    if(!cbSnap.exists()) throw new Error("Cashbox missing");
    const cb = cbSnap.data();
    const bal = Number(cb.balance||0);
    const yearNow = yOf(date);
    // yearly totals stored for current year only
    const curYear = String(new Date().getFullYear());
    const isCurrentYear = yearNow === curYear;

    const delta = kind==="IN" ? amount : -amount;
    const newBal = bal + delta;

    const upd = {
      balance: newBal,
      lastTxAt: date
    };
    if(isCurrentYear){
      upd.totalInYear = Number(cb.totalInYear||0) + (kind==="IN"?amount:0);
      upd.totalOutYear = Number(cb.totalOutYear||0) + (kind==="OUT"?amount:0);
    }
    t.update(cbRef, upd);

    const newTx = doc(txRef); // auto id
    t.set(newTx, {
      date,
      voucher,
      kind,
      amount,
      account,
      note: note || "",
      status: "active",
      ref: ref || null,
      createdAt: serverTimestamp(),
      createdBy: currentUser.uid
    });
  });
}

async function voidTx(txId){
  if(!isAdmin()) return;
  if(!confirm("تأكيد إلغاء السند؟ سيختفي من التقارير.")) return;

  const cbId = currentCashbox.id;
  const cbRef = cashboxRef(cbId);
  const tRef = doc(db, "cashboxes", cbId, "transactions", txId);
  await runTransaction(db, async (t)=>{
    const txSnap = await t.get(tRef);
    if(!txSnap.exists()) throw new Error("tx missing");
    const row = txSnap.data();
    if(row.status === "void") return;

    const cbSnap = await t.get(cbRef);
    const cb = cbSnap.data();
    const bal = Number(cb.balance||0);
    const amount = Number(row.amount||0);
    const delta = row.kind==="IN" ? -amount : amount; // reverse
    const newBal = bal + delta;

    const yearRow = yOf(row.date);
    const curYear = String(new Date().getFullYear());
    const isCurrentYear = yearRow === curYear;

    const upd = { balance: newBal };
    if(isCurrentYear){
      upd.totalInYear = Number(cb.totalInYear||0) + (row.kind==="IN"?-amount:0);
      upd.totalOutYear = Number(cb.totalOutYear||0) + (row.kind==="OUT"?-amount:0);
    }

    t.update(cbRef, upd);
    t.update(tRef, { status:"void", voidedAt: serverTimestamp(), voidedBy: currentUser.uid });
  });
  toast("تم الإلغاء");
  await loadStatement();
}

/* =========================
   Excel Export/Import for Transactions
========================= */
function makeStatementExcel(cb, from, to, opening, rows, totals, closing){
  // Header + table as AOA for better formatting
  const now = new Date();
  const header = [
    ["CashBoxes Pro"],
    [`الصندوق: ${cb.data.name||""}`],
    [`الفترة: من ${from} إلى ${to}`],
    [`تاريخ التقرير: ${now.toISOString().slice(0,19).replace('T',' ')}`],
    [`المستخدم: ${currentUser?.email||""}`],
    [],
    ["الرصيد الافتتاحي للفترة", opening, "", "مجموع المقبوضات", totals.tin, "", "مجموع المدفوعات", totals.tout, "", "الرصيد الختامي", closing],
    [],
    ["مسلسل","التاريخ","رقم السند","الحساب","البيان","مقبوضات","مدفوعات","الرصيد"]
  ];
  let run = opening;
  const body = [];
  rows.forEach((r, i)=>{
    if(r.status==="void") return;
    const receipt = r.kind==="IN" ? Number(r.amount||0) : 0;
    const payment = r.kind==="OUT" ? Number(r.amount||0) : 0;
    run = run + receipt - payment;
    body.push([i+1, r.date||"", r.voucher||"", r.account||"", r.note||"", receipt||"", payment||"", run]);
  });
  const footer = [
    [],
    ["", "", "", "", "الإجمالي", totals.tin, totals.tout, closing]
  ];
  return header.concat(body).concat(footer);
}

function exportStatementExcel(){
  if(!isAdmin()) return;
  const cb = currentCashbox;
  const from = $("fromDate").value;
  const to = $("toDate").value;

  const openingBalance = Number(cb.data.openingBalance||0);
  const opening = openingBalance + (window.__netBeforeFrom||0);
  const totals = sumTx(txCache);
  const closing = opening + (totals.tin - totals.tout);

  const aoa = makeStatementExcel(cb, from, to, opening, txCache, totals, closing);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  // set some column widths
  ws["!cols"] = [{wch:6},{wch:12},{wch:16},{wch:20},{wch:26},{wch:12},{wch:12},{wch:14}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Statement");

  const safeName = (cb.data.name||"cashbox").replace(/[\/:*?"<>|]/g,"_");
  const fileName = `transactions_${safeName}_${from}_to_${to}.xlsx`;
  XLSX.writeFile(wb, fileName);
}

async function importTransactionsFromExcel(file){
  if(!isAdmin()) return;
  if(!currentCashbox) return;
  const data = await file.arrayBuffer();
  const workbook = XLSX.read(data, { type:"array" });
  const first = workbook.SheetNames[0];
  const ws = workbook.Sheets[first];
  const json = XLSX.utils.sheet_to_json(ws, { defval:"" });

  // Expected columns (Arabic or English)
  const mapRow = (r)=>{
    const date = String(r["التاريخ"] || r["Date"] || "").slice(0,10);
    const account = String(r["الحساب"] || r["Account"] || r["الطرف"] || "").trim();
    const note = String(r["البيان"] || r["Statement"] || "").trim();
    const receipts = parseNum(r["مقبوضات"] || r["Receipts"] || 0);
    const payments = parseNum(r["مدفوعات"] || r["Payments"] || 0);
    return { date, account, note, receipts, payments, __raw:r };
  };

  const rows = json.map(mapRow);

  const errors = [];
  const ok = [];
  const seen = new Set(); // fingerprint to avoid duplicates in same file
  rows.forEach((r, idx)=>{
    const rowNo = idx+2; // + header
    if(!r.date) return errors.push({row: rowNo, msg:"التاريخ مفقود"});
    if(!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return errors.push({row: rowNo, msg:"صيغة التاريخ يجب YYYY-MM-DD"});
    if(!r.account) return errors.push({row: rowNo, msg:"الحساب/الطرف مفقود"});
    const hasIn = r.receipts>0;
    const hasOut = r.payments>0;
    if((hasIn && hasOut) || (!hasIn && !hasOut)) return errors.push({row: rowNo, msg:"ضع مبلغ في مقبوضات أو مدفوعات فقط"});
    const fp = `${r.date}|${r.account}|${r.note}|${r.receipts}|${r.payments}`;
    if(seen.has(fp)) return errors.push({row: rowNo, msg:"مكرر داخل الملف"});
    seen.add(fp);
    ok.push({ ...r, kind: hasIn?"IN":"OUT", amount: hasIn?r.receipts:r.payments });
  });

  openModal("استيراد Excel", `
    <div class="card" style="box-shadow:none">
      <div><b>عدد الصفوف:</b> ${rows.length}</div>
      <div><b>صالحة:</b> ${ok.length}</div>
      <div><b>أخطاء:</b> ${errors.length}</div>
      ${errors.length?`<div class="muted small" style="margin-top:10px">أول أخطاء:</div>
      <div class="muted small">${errors.slice(0,8).map(e=>`صف ${e.row}: ${escapeHtml(e.msg)}`).join("<br>")}</div>`:""}
      <button id="doImport" class="btn primary" style="margin-top:12px; width:100%" ${ok.length? "":"disabled"}>استيراد الصفوف الصالحة</button>
      <div class="muted small" style="margin-top:10px">سيتم توليد رقم سند تلقائي وتحديث رصيد الصندوق.</div>
    </div>
  `);
  $("doImport").onclick = async ()=>{
    try{
      $("doImport").disabled = true;
      let imported = 0;
      for(const r of ok){
        await createTransaction(currentCashbox.id, {
          date: r.date,
          account: r.account,
          note: r.note || "",
          kind: r.kind,
          amount: r.amount
        });
        imported++;
      }
      toast(`تم استيراد ${imported} صف`);
      closeModal();
      await loadStatement();
    }catch(e){
      console.error(e);
      toast("فشل الاستيراد");
      $("doImport").disabled = false;
    }
  };
}

/* =========================
   Cheques
========================= */
function openAddCheque(){
  const cbOptions = cashboxesCache.map(cb=> `<option value="${cb.id}">${escapeHtml(cb.data.name||"")}</option>`).join("");
  openModal("إضافة شيك", `
    <div class="label">الصندوق</div>
    <select id="cCashbox" class="input">${cbOptions}</select>
    <div class="label">رقم الشيك</div>
    <input id="cNo" class="input" placeholder="..." />
    <div class="label">قيمة الشيك</div>
    <input id="cAmt" class="input" inputmode="decimal" placeholder="0" />
    <div class="filterRow">
      <div>
        <div class="label">تاريخ الاستلام</div>
        <input id="cRec" class="input" type="date" value="${todayISO()}" />
      </div>
      <div>
        <div class="label">تاريخ الاستحقاق</div>
        <input id="cDue" class="input" type="date" value="${todayISO()}" />
      </div>
    </div>
    <div class="label">صورة الشيك (اختياري)</div>
    <input id="cImg" class="input" type="file" accept="image/*" />
    <button id="cSave" class="btn primary" style="margin-top:12px; width:100%">حفظ</button>
  `);
  $("cSave").onclick = async ()=>{
    const cashboxId = $("cCashbox").value;
    const chequeNo = $("cNo").value.trim();
    const amount = parseNum($("cAmt").value);
    const receivedDate = $("cRec").value;
    const dueDate = $("cDue").value;
    const file = $("cImg").files?.[0] || null;
    if(!cashboxId) return toast("اختر صندوق");
    if(!chequeNo) return toast("اكتب رقم الشيك");
    if(!(amount>0)) return toast("اكتب قيمة صحيحة");
    if(!receivedDate || !dueDate) return toast("اختر التواريخ");

    let imageUrl = "";
    if(file){
      const path = `cheques/${cashboxId}/${Date.now()}_${file.name}`.replace(/\s+/g,"_");
      const r = sRef(storage, path);
      await uploadBytes(r, file);
      imageUrl = await getDownloadURL(r);
    }
    await addDoc(collection(db,"cheques"), {
      cashboxId,
      chequeNo,
      amount,
      receivedDate,
      dueDate,
      status: "pending",
      collectedAt: null,
      collectedDate: null,
      imageUrl: imageUrl || "",
      createdAt: serverTimestamp(),
      createdBy: currentUser.uid
    });
    toast("تم إضافة الشيك");
    closeModal();
  };
}

async function collectCheque(chequeId){
  if(!isAdmin()) return;
  const cref = doc(db,"cheques", chequeId);
  const snap = await getDoc(cref);
  if(!snap.exists()) return toast("غير موجود");
  const d = snap.data();
  if(d.status !== "pending") return;

  if(!confirm("تأكيد: تم الاستلام/التحصيل؟")) return;

  // Mark collected and create IN transaction on same cashbox (professional)
  const date = todayISO();
  await runTransaction(db, async (t)=>{
    const cSnap = await t.get(cref);
    if(!cSnap.exists()) throw new Error("missing");
    const cd = cSnap.data();
    if(cd.status !== "pending") return;

    t.update(cref, {
      status: "collected",
      collectedAt: serverTimestamp(),
      collectedDate: date
    });
  });

  // Create related transaction
  try{
    await createTransaction(d.cashboxId, {
      date,
      account: `تحصيل شيك (${d.chequeNo})`,
      note: "",
      kind: "IN",
      amount: Number(d.amount||0),
      ref: { kind:"cheque", id: chequeId }
    });
  }catch(e){
    console.warn("collect tx failed", e);
  }

  toast("تم التحصيل");
}

/* =========================
   Notifications (local while app open)
========================= */
async function requestLocalNotifs(){
  if(!("Notification" in window)) return toast("الإشعارات غير مدعومة");
  if(Notification.permission === "granted") return true;
  const perm = await Notification.requestPermission();
  if(perm !== "granted") toast("تم رفض الإشعارات");
  return perm === "granted";
}

function maybeNotifyDueCheques(){
  // Notify once per session per cheque when due/overdue
  if(Notification.permission !== "granted") return;
  const today = todayISO();
  const key = "__notifiedCheques";
  const notified = new Set(JSON.parse(sessionStorage.getItem(key) || "[]"));
  const due = chequesCache.filter(c=> c.data.status==="pending" && (c.data.dueDate||"") <= today);
  for(const c of due){
    if(notified.has(c.id)) continue;
    notified.add(c.id);
    const d = c.data;
    new Notification("شيك مستحق", {
      body: `شيك رقم ${d.chequeNo} • قيمة ${money(d.amount)} • استحقاق ${d.dueDate}`,
      icon: "icon-192.png"
    });
  }
  sessionStorage.setItem(key, JSON.stringify(Array.from(notified)));
}

/* =========================
   Reset All (archive-like)
========================= */
async function resetAllData(){
  if(!isAdmin()) return;
  const conf = $("resetConfirm").value.trim();
  if(conf !== "RESET-ALL") return toast("اكتب RESET-ALL للتأكيد");
  if(!confirm("آخر تأكيد: سيتم تصفير كل شيء.")) return;

  $("resetMsg").textContent = "جارٍ التصفير...";
  const batch = writeBatch(db);
  const curYear = String(new Date().getFullYear());

  // 1) archive cheques (mark archived)
  const cheqSnap = await getDocs(collection(db,"cheques"));
  cheqSnap.docs.forEach(d=>{
    batch.update(d.ref, { status:"archived", archivedAt: serverTimestamp(), archivedBy: currentUser.uid });
  });

  // 2) void all transactions in all cashboxes
  for(const cb of cashboxesCache){
    const txs = await getDocs(collection(db,"cashboxes", cb.id, "transactions"));
    txs.docs.forEach(d=>{
      batch.update(d.ref, { status:"void", voidedAt: serverTimestamp(), voidedBy: currentUser.uid });
    });
    // 3) reset cashbox balances to opening, totals year = 0, lastTxAt = null
    batch.update(cashboxRef(cb.id), {
      balance: Number(cb.data.openingBalance||0),
      totalInYear: 0,
      totalOutYear: 0,
      lastTxAt: null
    });
    // 4) reset counters for current year
    batch.set(countersRef(cb.id, curYear), { rc:0, py:0 }, { merge:true });
  }

  await batch.commit();
  $("resetMsg").textContent = "تم التصفير.";
  toast("تم تصفير البيانات");
}

/* =========================
   Routes
========================= */
function go(route){
  closeDrawer();
  if(route==="dashboard") showView("Dashboard");
  if(route==="cashboxes") showView("Cashboxes");
  if(route==="cheques") showView("Cheques");
  if(route==="report") showView("Report");
  if(route==="settings") showView("Settings");
}

/* =========================
   Events
========================= */
function bindUI(){
  initTheme();
  $("btnTheme").onclick = toggleTheme;

  $("btnMenu").onclick = openDrawer;
  $("btnCloseDrawer").onclick = closeDrawer;

  document.querySelectorAll(".navBtn[data-route]").forEach(btn=>{
    btn.onclick = ()=> go(btn.getAttribute("data-route"));
  });

  $("btnLogout").onclick = async ()=>{
    await signOut(auth);
  };

  $("btnLogin").onclick = async ()=>{
    const email = $("loginEmail").value.trim();
    const pass = $("loginPass").value;
    $("loginErr").classList.add("hidden");
    try{
      await signInWithEmailAndPassword(auth, email, pass);
    }catch(e){
      console.error(e);
      $("loginErr").textContent = "فشل الدخول. تأكد من البريد وكلمة المرور.";
      $("loginErr").classList.remove("hidden");
    }
  };

  $("btnAddCashbox").onclick = ()=> isAdmin() ? openAddCashbox() : null;
  $("btnAddTx").onclick = ()=> isAdmin() ? openAddTx() : null;
  $("btnBack").onclick = ()=> { currentCashbox=null; showView("Cashboxes"); };

  $("btnApplyRange").onclick = loadStatement;
  $("btnExportExcel").onclick = exportStatementExcel;
  $("importExcel").addEventListener("change", async (e)=>{
    const file = e.target.files?.[0];
    e.target.value = "";
    if(file) await importTransactionsFromExcel(file);
  });

  // Cheques
  $("btnAddCheque").onclick = async ()=>{
    if(!isAdmin()) return;
    await requestLocalNotifs(); // ask once
    openAddCheque();
  };
  document.querySelectorAll(".tabBtn").forEach(btn=>{
    btn.onclick = ()=>{
      document.querySelectorAll(".tabBtn").forEach(b=>b.classList.remove("active"));
      btn.classList.add("active");
      activeChequeTab = btn.getAttribute("data-tab");
      renderCheques();
    };
  });

  // report export
  $("btnExportBalances").onclick = ()=>{
    if(!isAdmin()) return;
    const now = todayISO();
    const rows = cashboxesCache.map((cb,i)=>({
      "مسلسل": i+1,
      "اسم الصندوق": cb.data.name||"",
      "رصيد افتتاحي": Number(cb.data.openingBalance||0),
      "مجموع المقبوضات (السنة)": Number(cb.data.totalInYear||0),
      "مجموع المدفوعات (السنة)": Number(cb.data.totalOutYear||0),
      "الرصيد الحالي": Number(cb.data.balance||0)
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [{wch:6},{wch:22},{wch:14},{wch:20},{wch:20},{wch:14}];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Balances");
    XLSX.writeFile(wb, `cashboxes_balances_${now}.xlsx`);
  };

  // settings reset
  $("btnResetAll").onclick = resetAllData;

  // modal
  $("modalClose").onclick = closeModal;
  $("modal").addEventListener("click", (e)=>{
    if(e.target === $("modal")) closeModal();
  });

  $("btnRefresh").onclick = ()=>{
    renderDashboard();
    renderBalancesReport();
    renderCheques();
    toast("تم التحديث");
  };
}

/* =========================
   Auth flow
========================= */
async function init(){
  bindUI();
  await initPWA();

  onAuthStateChanged(auth, async (user)=>{
    currentUser = user;
    if(!user){
      // cleanup
      if(unsubCashboxes) unsubCashboxes();
      if(unsubCheques) unsubCheques();
      cashboxesCache=[]; chequesCache=[]; txCache=[];
      $("userEmail").textContent = "—";
      currentRole = "viewer";
      applyRoleUI();
      showView("Login");
      return;
    }

    $("userEmail").textContent = user.email || "—";
    currentRole = await ensureUserDoc(user);
    applyRoleUI();

    // Ask notif permission once for admin so due cheques notify while open
    if(isAdmin()) requestLocalNotifs();

    subCashboxes();
    subCheques();

    showView("Dashboard");
  });
}

init();
