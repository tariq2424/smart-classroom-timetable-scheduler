// server.js
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const app = express();
app.use(cors());
app.use(express.json());

const USERS_FILE = "./users.json";
const INPUTS_FILE = "./inputs.json";
const TIMETABLES_FILE = "./timetables.json";

function loadFile(file) {
  if (!fs.existsSync(file)) return [];
  try { return JSON.parse(fs.readFileSync(file, "utf8") || "[]"); } catch (e) { return []; }
}
function saveFile(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2)); }

app.get("/api/test", (req, res) => res.json({ message: "Backend running ✅", time: new Date().toISOString() }));

// auth (register/login) - unchanged
app.post("/api/register", (req,res) => {
  const { username, email, password } = req.body;
  if (!email || !password) return res.status(400).json({ status:"error", message:"Email and password required" });
  const users = loadFile(USERS_FILE);
  if (users.find(u=>u.email===email)) return res.status(400).json({ status:"error", message:"User exists" });
  const hash = bcrypt.hashSync(password, 8);
  const newUser = { id: Date.now(), username: username||email.split("@")[0], email, password: hash };
  users.push(newUser); saveFile(USERS_FILE, users);
  res.json({ status:"ok", id:newUser.id });
});
app.post("/api/login", (req,res) => {
  const { email, password } = req.body;
  const users = loadFile(USERS_FILE);
  const user = users.find(u=>u.email===email);
  if (!user) return res.status(401).json({ status:"error", message:"Invalid email" });
  if (!bcrypt.compareSync(password, user.password)) return res.status(401).json({ status:"error", message:"Invalid password" });
  const token = jwt.sign({ id:user.id }, "secretKey", { expiresIn:"6h" });
  res.json({ status:"ok", token, user_id:user.id });
});

// Save inputs
app.post("/api/inputs/save", (req,res) => {
  const data = req.body;
  const inputs = loadFile(INPUTS_FILE);
  const newInput = { id: Date.now(), created_at: Date.now(), ...data };
  inputs.push(newInput); saveFile(INPUTS_FILE, inputs);
  return res.json({ status:"ok", inputs_id:newInput.id });
});
app.get("/api/inputs/:id", (req,res) => {
  const id = Number(req.params.id);
  const inputs = loadFile(INPUTS_FILE);
  const found = inputs.find(i=>i.id===id);
  if (!found) return res.status(404).json({ status:"error", message:"Not found" });
  res.json(found);
});

// Helper util
const shuffle = (arr) => {
  const a = arr.slice(); for (let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]] } return a;
};

// Generate timetables with constraints
app.post("/api/generate", (req,res) => {
  const { inputs_id } = req.body;
  const inputsList = loadFile(INPUTS_FILE);
  const timetables = loadFile(TIMETABLES_FILE);
  const input = inputsList.find(x=>x.id===inputs_id);
  if (!input) return res.status(404).json({ status:"error", message:"Inputs not found" });

  const DAYS = ["MON","TUE","WED","THU","FRI"]; // SAT off
  const PERIODS = Number(input.periods) || 6;
  const timeSlotsAll = [
    "10:55 TO 11:55", "11:55 TO 12:55", "13:20 TO 14:20",
    "14:20 TO 15:20", "15:30 TO 16:30", "16:30 TO 17:30"
  ];
  const timeSlots = timeSlotsAll.slice(0, PERIODS);

  // Subjects
  const subjects = Array.isArray(input.subjects) ? input.subjects.slice() : [];
  // normalize fields (ensure keys exist)
  subjects.forEach(s => {
    s.name = (s.name||"").toString();
    s.initial = (s.initial||"").toString();
    s.faculty = (s.faculty||"").toString();
    s.room = s.room || "";
    s.labRooms = Array.isArray(s.labRooms) ? s.labRooms : (s.labRooms ? [s.labRooms] : []);
    s.is_lab = !!s.is_lab;
    s.lectures_per_week = Number(s.lectures_per_week) || 3;
  });

  const subGroups = Number(input.subGroupsPerBatch) || 4;
  const batchNames = Array.isArray(input.batchNames) && input.batchNames.length>=2 ? input.batchNames : ["A","B"];
  const pairs = [];
  for (let i=1;i<=subGroups;i++) pairs.push({ a:`${batchNames[0]}${i}`, b:`${batchNames[1]}${i}` });

  const labSubjects = subjects.filter(s=>s.is_lab);
  const lectureSubjects = subjects.filter(s=>!s.is_lab);

  const optionsCount = Number(input.optionsCount) || 5;

  // Generator for one option: strong constraints applied
  function generateOption(optionIndex){
    // LAB table: we want labs to rotate daily and avoid repeating same lab for same pair every day
    // We'll build a daily permutation of labSubjects (or if fewer, repeat but rotate)
    const labRows = [];
    if (labSubjects.length === 0) {
      for (let d=0; d<DAYS.length; d++) labRows.push({ day: DAYS[d], cells: pairs.map(()=> "—") });
    } else {
      // create a seed rotation based on optionIndex for variety
      let perm = shuffle(labSubjects);
      // If labSubjects < pairs, we will reuse with rotation
      for (let d=0; d<DAYS.length; d++){
        const row = { day: DAYS[d], cells: [] };
        for (let pi=0; pi<pairs.length; pi++){
          const subj = perm[(pi + d + optionIndex) % perm.length]; // rotate using day & optionIndex
          let labRoom = subj.room || `LAB-${pi+1}`;
          if (Array.isArray(subj.labRooms) && subj.labRooms.length >= pairs.length){
            labRoom = subj.labRooms[pi] || labRoom;
          }
          row.cells.push(`${pairs[pi].a}/${pairs[pi].b} ${subj.name}(${subj.initial})-${labRoom}`);
        }
        labRows.push(row);
      }
    }

    // LECTURE timetable: reserve lab block as 2-hour (we choose middle block: indexes 2 & 3 if exist)
    const LAB_START_INDEX = (PERIODS>=4) ? 2 : Math.max(0, Math.floor(PERIODS/2)-1); // prefer 2
    const lectureRows = [];
    for (let p=0;p<PERIODS;p++){
      lectureRows.push({ time: timeSlots[p]||`PERIOD ${p+1}`, cells: Array(DAYS.length).fill("—") });
    }

    // target lecture counts
    const target = {};
    lectureSubjects.forEach(s => { target[s.name] = Number(s.lectures_per_week) || 3 });

    // track per-day scheduled subjects (to prevent subject twice same day)
    // and booked faculty per slot to avoid collisions
    const facultyBooked = {}; // key day_period -> Set
    const subjectScheduledCount = {}; // total scheduled count

    // initialize counts
    lectureSubjects.forEach(s => subjectScheduledCount[s.name] = 0);

    // First pass: try to fill each day/period with subjects that have remaining quota and not scheduled that day
    for (let d=0; d<DAYS.length; d++){
      for (let p=0; p<PERIODS; p++){
        // lab block -> mark as LAB
        if (p === LAB_START_INDEX || p === LAB_START_INDEX+1){
          lectureRows[p].cells[d] = "LAB (See Lab Timetable)";
          continue;
        }
        const slotKey = `${d}_${p}`;
        facultyBooked[slotKey] = facultyBooked[slotKey] || new Set();

        // choose candidate subject with remaining quota and not already scheduled this day
        // create list of candidates and sort by remaining quota desc (to place high-demand first)
        const scheduledToday = new Set();
        for (let q=0; q<PERIODS; q++){
          const current = lectureRows[q] && lectureRows[q].cells && lectureRows[q].cells[d];
          if (current && current !== "LAB (See Lab Timetable)") {
            // extract subject name from display format "NAME(INIT)-ROOM"
            const m = current.match(/^([^()]+)/);
            if (m) scheduledToday.add(m[1].trim());
          }
        }

        // candidate pool: lectureSubjects (shuffle to get different options)
        const pool = shuffle(lectureSubjects.slice());
        // sort pool by remaining needed (target - scheduled)
        pool.sort((a,b) => ((target[a.name]||0) - (subjectScheduledCount[a.name]||0)) < ((target[b.name]||0) - (subjectScheduledCount[b.name]||0)) ? 1 : -1 );

        let chosen = null;
        for (let s of pool){
          if (scheduledToday.has(s.name)) continue; // avoid same subject twice same day
          if ((subjectScheduledCount[s.name] || 0) >= (target[s.name] || 0)) continue; // already met target
          // check faculty not booked this slot
          if (facultyBooked[slotKey].has(s.faculty)) continue;
          chosen = s;
          break;
        }

        // fallback: if none found, pick a subject that won't cause faculty collision
        if (!chosen) {
          for (let s of pool){
            if (facultyBooked[slotKey].has(s.faculty)) continue;
            chosen = s; break;
          }
        }

        // final fallback: any subject (to fill slot)
        if (!chosen) chosen = pool[0] || { name: "—", initial:"", faculty:"", room:"ROOM-1" };

        facultyBooked[slotKey].add(chosen.faculty);
        subjectScheduledCount[chosen.name] = (subjectScheduledCount[chosen.name]||0) + 1;

        const room = chosen.room || chosen.lectureRoom || "ROOM-1";
        lectureRows[p].cells[d] = `${chosen.name}(${chosen.initial})-${room}`;
      }
    }

    // Second pass: if some subjects didn't reach desired target, try to replace some flexible slots
    const deficits = lectureSubjects.filter(s => (subjectScheduledCount[s.name]||0) < (target[s.name]||0));
    if (deficits.length > 0) {
      // attempt replacements (simple heuristic): for each deficit subject, look for any day/period with a subject that exceeded its need and swap
      for (let need of deficits){
        const needCount = (target[need.name]||0) - (subjectScheduledCount[need.name]||0);
        for (let rep=0; rep<needCount; rep++){
          let placed = false;
          for (let d=0; d<DAYS.length && !placed; d++){
            for (let p=0; p<PERIODS && !placed; p++){
              if (p===LAB_START_INDEX || p===LAB_START_INDEX+1) continue;
              const cur = lectureRows[p].cells[d];
              if (!cur || cur === "LAB (See Lab Timetable)") continue;
              const curName = (cur.match(/^([^()]+)/) || [null])[1];
              if (!curName) continue;
              // if curName currently has scheduledCount > target, and faculty/room allow swap
              if ((subjectScheduledCount[curName]||0) > (target[curName]||0)) {
                // check faculty of need is not booked in this slot
                const slotKey = `${d}_${p}`;
                if (facultyBooked[slotKey] && facultyBooked[slotKey].has(need.faculty)) continue;
                // perform swap
                const room = need.room || need.lectureRoom || "ROOM-1";
                lectureRows[p].cells[d] = `${need.name}(${need.initial})-${room}`;
                facultyBooked[slotKey].add(need.faculty);
                subjectScheduledCount[need.name] = (subjectScheduledCount[need.name]||0) + 1;
                // decrement old
                subjectScheduledCount[curName] = Math.max(0, (subjectScheduledCount[curName]||0) - 1);
                placed = true;
              }
            }
          }
        }
      }
    }

    const facultiesMap = [];
    const seenF = new Set();
    subjects.forEach(s => {
      if (!s.faculty) return;
      if (!seenF.has(s.faculty)) { facultiesMap.push({ initial: s.initial, name: s.faculty }); seenF.add(s.faculty); }
    });

    return {
      name: `Option-${Math.floor(Math.random()*10000)}`,
      rows: lectureRows,
      faculties: facultiesMap,
      labRows
    };
  } // end generateOption

  // produce optionsCount options
  const options = [];
  for (let i=0;i<optionsCount;i++) options.push(generateOption(i));

  // store record
  timetables.push({ id: Date.now(), inputs_id, options, created_at: Date.now() });
  saveFile(TIMETABLES_FILE, timetables);

  // return structure: options array (each with rows, faculties, labRows)
  return res.json({ options, meta: { batchLabel: input.batchLabel||"", semester: input.semester||"", branch: input.branch||"" } });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Server running on port ${PORT}`);
});
