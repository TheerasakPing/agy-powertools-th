<div align="center">
  <img src="assets/logo.svg" width="72" height="72" alt="โลโก้ Agy Powertools" />
  <h1>Agy Powertools — ฉบับภาษาไทย</h1>
  <p><strong>ส่วนเสริมเพิ่มความสามารถให้ Antigravity 2.0</strong></p>
  <p>รองรับ 13 ภาษา / สถิติบริบทและการใช้งาน / จัดการบทสนทนา / สลับหลายบัญชี / พร็อกซี / ซิงก์หลายอุปกรณ์ / SSH และ WSL2</p>
  <p>
    <a href="https://github.com/TheerasakPing/agy-powertools-th/releases"><img src="https://img.shields.io/github/v/release/TheerasakPing/agy-powertools-th?label=รุ่นล่าสุด&color=2563eb" height="20" alt="รุ่นล่าสุด" /></a>
    <a href="https://github.com/TheerasakPing/agy-powertools-th/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/TheerasakPing/agy-powertools-th/ci.yml?label=CI" height="20" alt="สถานะ CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/TheerasakPing/agy-powertools-th?label=สัญญาอนุญาต&color=16a34a" height="20" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Antigravity-2.35.x-0f172a" height="20" alt="Antigravity 2.35.x" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933" height="20" alt="Node.js >= 22.13" />
  </p>
  <p><strong>ภาษาไทย</strong> | <a href="README_EN.md">English</a> | <a href="docs/README_ZH_TW.md">繁體中文</a> | <a href="docs/README_FR.md">Français</a> | <a href="docs/README_JA.md">日本語</a> | <a href="docs/README_KO.md">한국어</a> | <a href="docs/README_DE.md">Deutsch</a> | <a href="docs/README_ES.md">Español</a> | <a href="docs/README_RU.md">Русский</a> | <a href="docs/README_VI.md">Tiếng Việt</a> | <a href="docs/README_PT_BR.md">Português (BR)</a> | <a href="docs/README_TR.md">Türkçe</a></p>
</div>

<p align="center">
  <img src="docs/images/hero-workspace.png" alt="หน้าจอการทำงานของ Agy Powertools" width="100%" />
</p>

> Agy Powertools ทำงานผ่านอินเทอร์เฟซดีบักภายในเครื่องของ Antigravity โดยอ่านข้อมูล SQLite และบันทึกบทสนทนา JSONL ในเครื่อง ไม่แก้ไขไฟล์ติดตั้งของไคลเอนต์

---

## ภาพรวม

Agy Powertools เป็นส่วนเสริมที่เพิ่มเครื่องมือและข้อมูลประกอบการทำงานให้ Antigravity โดยยังคงประสบการณ์ใช้งานเดิมไว้ มีภาษาอินเทอร์เฟซให้เลือก 13 ภาษา รวมถึงภาษาไทย

## คุณสมบัติหลัก

- **ภาษาอินเทอร์เฟซ 13 ภาษา** — แปลเมนู แถบด้านข้าง หน้าตั้งค่า กล่องสิทธิ์ และแผง Swarm พร้อมรองรับพจนานุกรมกำหนดเองผ่าน `custom-i18n.json`
- **ข้อมูลบริบทและโควตา** — แสดงการใช้บริบท ความเร็วการสร้างคำตอบ สถิติ Token และโควตา 5 ชั่วโมง/รายสัปดาห์
- **แดชบอร์ดการใช้งาน** — สรุปจำนวนคำขอ ค่าใช้จ่าย แคช และกิจกรรมย้อนหลัง พร้อมรองรับการรวมสถิติจากหลายอุปกรณ์
- **ค้นหาและจัดการบทสนทนา** — ค้นหาข้อความ โค้ด และคำสั่งเทอร์มินัล สร้างบทสนทนาแยกสาขา และแก้ไขข้อความที่ส่งไปแล้ว
- **ปรับปรุงหน้าตาและการทำงาน** — โหมดจัดวางแบบกะทัดรัด สีข้อความผู้ใช้ เอฟเฟกต์แสง และแผงความคืบหน้าของ Agent
- **หลายบัญชีและพร็อกซี** — สลับบัญชี Google และกำหนดพร็อกซี HTTP/SOCKS5 แยกจากระบบได้ (ปิดไว้เป็นค่าเริ่มต้น)
- **SSH และ WSL2** — อ่านสถิติจากเครื่องระยะไกลและรองรับสภาพแวดล้อม Windows + WSL2
- **เครื่องมือ AI ขั้นสูง** — แปลกระบวนการคิด คาดการณ์ข้อความถัดไป และมอบหมายงานให้ Subagent ผ่าน MCP (ปิดไว้เป็นค่าเริ่มต้น)

## ภาพตัวอย่าง

<table>
  <tr>
    <th width="50%">บริบท ความเร็ว และโควตา</th>
    <th width="50%">แผงภาพรวมและความคืบหน้า</th>
  </tr>
  <tr>
    <td><img src="docs/images/card-composer.png" alt="ข้อมูลบริบทและโควตา" width="100%" /></td>
    <td><img src="docs/images/card-overview-panel.png" alt="แผงภาพรวม" width="100%" /></td>
  </tr>
  <tr>
    <th>แดชบอร์ดธีมสว่าง</th>
    <th>หน้าตั้งค่า</th>
  </tr>
  <tr>
    <td><img src="docs/images/card-dashboard-light.png" alt="แดชบอร์ดธีมสว่าง" width="100%" /></td>
    <td><img src="docs/images/card-settings.png" alt="หน้าตั้งค่า" width="100%" /></td>
  </tr>
</table>

## ความต้องการของระบบ

- ติดตั้งและเปิด Antigravity อย่างน้อยหนึ่งครั้ง
- Node.js เวอร์ชัน 22.13 ขึ้นไป (หากไม่มี โปรแกรมจะพยายามใช้ Node.js ที่มาพร้อม Antigravity)
- รองรับ Windows, macOS, Linux และ WSL2

## การติดตั้ง

### Windows

เปิด PowerShell ในโฟลเดอร์โปรเจกต์ แล้วเรียกใช้:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

### macOS / Linux / WSL2

```sh
sh ./install.sh
```

หรือใช้ Agent ที่สามารถเรียกใช้คำสั่งในเครื่องได้ โดยให้เปิดอ่าน `docs/INSTALL_AGENT.md` ก่อน แล้วใช้ตัวติดตั้งที่โครงการเตรียมไว้

การติดตั้งทับจะเก็บการตั้งค่าเดิมไว้ ไม่บังคับปิด Antigravity หลังติดตั้งเสร็จ ให้รีสตาร์ท Antigravity เพื่อให้ส่วนเสริมเริ่มทำงาน

## การตั้งค่าภาษาไทย

1. เปิด Antigravity แล้วเข้าเมนู **Powertools → Settings → General & Appearance**
2. เลือก **Language → ไทย**
3. หากไม่พบภาษาไทย ให้ตรวจสอบว่าไฟล์ `lib/locales/th.mjs` อยู่ในชุดติดตั้ง
4. รีสตาร์ท Antigravity หากเมนูบางส่วนยังไม่เปลี่ยนภาษา

> หมายเหตุ: การเลือกภาษาในหน้าตั้งค่าจะเป็นตัวกำหนดภาษาอินเทอร์เฟซ ส่วนข้อความจาก Agent หรือบริการภายนอกอาจยังเป็นภาษาต้นทางได้ ต้องตรวจสอบแหล่งข้อความแยกต่างหาก

## การอัปเดตและถอนการติดตั้ง

- ตรวจสอบอัปเดตได้ที่ **Powertools → Settings → About → Check for Updates**
- Windows: เรียกใช้ `uninstall.ps1`
- macOS / Linux / WSL2: เรียกใช้ `uninstall.sh`
- เพิ่ม `--keep-settings` เพื่อเก็บการตั้งค่าส่วนตัวไว้

## การพัฒนาและทดสอบ

ต้องใช้ Node.js 22.13 ขึ้นไป:

```sh
npm ci
npm test
node scripts/build-release.mjs
```

## โครงสร้างภาษา

- `lib/locales/` — ไฟล์คำแปลของแต่ละภาษา
- `lib/locales/th.mjs` — ชุดคำแปลภาษาไทย
- `lib/locales/index.mjs` — รายการภาษาและตัวเลือกชุดคำแปล
- `custom-i18n.json` — พจนานุกรมเพิ่มเติมที่ผู้ใช้กำหนดเอง (ถ้ามี)

## การมีส่วนร่วมและการรายงานปัญหา

หากพบข้อความที่ยังไม่เป็นภาษาไทย โปรดแจ้งพร้อมระบุหน้าจอ ขั้นตอนที่ทำให้เกิดปัญหา และข้อความที่พบ เพื่อให้ตรวจสอบได้ว่าข้อความนั้นมาจากชุดคำแปลของส่วนเสริมหรือจาก Antigravity/บริการภายนอก

- [รายงานปัญหา](https://github.com/TheerasakPing/agy-powertools-th/issues)
- [ซอร์สโค้ด](https://github.com/TheerasakPing/agy-powertools-th)
- [ประวัติการเปลี่ยนแปลง](https://github.com/TheerasakPing/agy-powertools-th/releases)

## สัญญาอนุญาต

เผยแพร่ภายใต้สัญญาอนุญาต MIT ดูรายละเอียดในไฟล์ [LICENSE](LICENSE)
