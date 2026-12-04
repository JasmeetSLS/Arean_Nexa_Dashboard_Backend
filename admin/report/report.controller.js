const pool     = require('../../config/db');
const ExcelJS = require('exceljs');
const AdmZip = require('adm-zip'); // Import AdmZip

exports.exportArenaDailyReport = async (req, res) => {
  try {
    const { project, date } = req.query;

    if (!date) {
      return res.status(400).json({ success: false, error: 'date is required (YYYY-MM-DD)' });
    }
    if (!project) {
      return res.status(400).json({ success: false, error: 'project is required' });
    }

    // 1. FETCH DATA
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, 
              t.name AS trainer_name, t.agency
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.date = ? AND p.project_name = ?
       ORDER BY p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [date, project]
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found' });
    }

    const now = new Date();

    // Date-only helper for Excel: avoids timezone shifting "2026-11-19" to "2026-11-18"
    const toExcelDateOnly = (dateStr) => {
      const [y, m, d] = String(dateStr).split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d));
    };

    // Parse "9:30 AM" into a full Date on the given date
    const parseTimeToDate = (dateStr, timeStr) => {
      if (!timeStr) return null;
      const match = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (!match) return null;
      let h = parseInt(match[1], 10);
      const m = parseInt(match[2], 10);
      const ampm = match[3].toUpperCase();
      if (ampm === 'PM' && h !== 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      const d = new Date(dateStr + 'T00:00:00');
      if (isNaN(d.getTime())) return null;
      d.setHours(h, m, 0, 0);
      return d;
    };

    const enriched = participants.map(p => {
      const slotEnd = parseTimeToDate(date, p.time_to);
      const slotCompleted = slotEnd ? slotEnd < now : false;
      const isAppeared = ['Completed', 'In Progress'].includes(p.round_status);
      const certStatusStr = isAppeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : '';
      return { ...p, slotCompleted, isAppeared, certStatusStr };
    });

    // Dynamic roles
    const rolesSet = [...new Set(enriched.map(p => p.role).filter(Boolean))].sort();
    const roles = rolesSet.length ? rolesSet : ['Unknown'];
    const numRoles = roles.length;

    const wb = new ExcelJS.Workbook();

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');

    const row1 = ['MAIN ROUND DATE', 'REGION'];
    let colIdx = 2;

    const groups = [
      { label: 'Mapped', count: numRoles + 1 },
      { label: 'Expected Attendance as per Last Time Slots', count: numRoles + 1 },
      { label: 'Appeared', count: numRoles + 1 },
      { label: 'Certified', count: numRoles + 1 },
    ];

    groups.forEach(g => { row1[colIdx] = g.label; colIdx += g.count; });
    row1[colIdx] = 'Appeared %(As per Slots)'; colIdx++;
    row1[colIdx] = '% (as per Mapped)'; colIdx++;
    row1[colIdx] = 'Certified %';
    for (let i = 0; i < row1.length; i++) if (row1[i] === undefined) row1[i] = '';
    wsSummary.addRow(row1);

    const row2 = ['', ''];
    groups.forEach(() => { roles.forEach(r => row2.push(r)); row2.push('Total'); });
    row2.push(''); row2.push('');
    roles.forEach(r => row2.push(r));
    row2.push('Total');
    wsSummary.addRow(row2);

    // Merge header groups
    let mergeCol = 3;
    groups.forEach(g => {
      wsSummary.mergeCells(1, mergeCol, 1, mergeCol + g.count - 1);
      mergeCol += g.count;
    });
    wsSummary.mergeCells(1, mergeCol, 2, mergeCol); mergeCol++;
    wsSummary.mergeCells(1, mergeCol, 2, mergeCol); mergeCol++;
    wsSummary.mergeCells(1, mergeCol, 1, mergeCol + numRoles);

    wsSummary.mergeCells('A1:A2');
    wsSummary.mergeCells('B1:B2');

    [1, 2].forEach(r => {
      wsSummary.getRow(r).eachCell({ includeEmpty: true }, cell => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });
    wsSummary.getRow(1).height = 30;
    wsSummary.getRow(2).height = 20;

    const regions = [...new Set(enriched.map(p => p.region).filter(Boolean))].sort();

    let gtMapped = Array(numRoles).fill(0), gtMappedT = 0;
    let gtExpected = Array(numRoles).fill(0), gtExpectedT = 0;
    let gtApp = Array(numRoles).fill(0), gtAppT = 0;
    let gtCert = Array(numRoles).fill(0), gtCertT = 0;

    const pctStartCol = 3 + 4 * (numRoles + 1);

    regions.forEach(reg => {
      const rRows = enriched.filter(p => p.region === reg);

      const mapped   = roles.map(role => rRows.filter(p => p.role === role).length);
      const expected = roles.map(role => rRows.filter(p => p.role === role && p.slotCompleted).length);
      const app      = roles.map(role => rRows.filter(p => p.role === role && p.isAppeared).length);
      const cert     = roles.map(role => rRows.filter(p => p.role === role && p.isAppeared && p.cert_status === 'Pass').length);

      const tMap = mapped.reduce((a, b) => a + b, 0);
      const tExp = expected.reduce((a, b) => a + b, 0);
      const tApp = app.reduce((a, b) => a + b, 0);
      const tCert = cert.reduce((a, b) => a + b, 0);

      mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += tMap;
      expected.forEach((v, i) => gtExpected[i] += v); gtExpectedT += tExp;
      app.forEach((v, i) => gtApp[i] += v); gtAppT += tApp;
      cert.forEach((v, i) => gtCert[i] += v); gtCertT += tCert;

      const appPctSlots = tExp > 0 ? tApp / tExp : 0;
      const appPctMapped = tMap > 0 ? tApp / tMap : 0;
      const certPctPerRole = roles.map((r, i) => app[i] > 0 ? cert[i] / app[i] : 0);
      const certPctTotal = tApp > 0 ? tCert / tApp : 0;

      const row = wsSummary.addRow([
        toExcelDateOnly(date), reg,
        ...mapped, tMap,
        ...expected, tExp,
        ...app, tApp,
        ...cert, tCert,
        appPctSlots, appPctMapped,
        ...certPctPerRole, certPctTotal
      ]);

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 1) cell.numFmt = 'dd-mmm-yy';
      });

      [pctStartCol, pctStartCol + 1,
       ...Array.from({ length: numRoles + 1 }, (_, i) => pctStartCol + 2 + i)
      ].forEach(ci => {
        const cell = row.getCell(ci);
        if (cell.value !== null && cell.value !== undefined) cell.numFmt = '0%';
      });
    });

    // Grand total
    const gtAppPctSlots = gtExpectedT > 0 ? gtAppT / gtExpectedT : 0;
    const gtAppPctMapped = gtMappedT > 0 ? gtAppT / gtMappedT : 0;
    const gtCertPctPerRole = roles.map((r, i) => gtApp[i] > 0 ? gtCert[i] / gtApp[i] : 0);
    const gtCertPctTotal = gtAppT > 0 ? gtCertT / gtAppT : 0;

    const gtRow = wsSummary.addRow([
      'Grand Total', '',
      ...gtMapped, gtMappedT,
      ...gtExpected, gtExpectedT,
      ...gtApp, gtAppT,
      ...gtCert, gtCertT,
      gtAppPctSlots, gtAppPctMapped,
      ...gtCertPctPerRole, gtCertPctTotal
    ]);

    gtRow.eachCell({ includeEmpty: true }, cell => {
      cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
    [pctStartCol, pctStartCol + 1,
     ...Array.from({ length: numRoles + 1 }, (_, i) => pctStartCol + 2 + i)
    ].forEach(ci => {
      const cell = gtRow.getCell(ci);
      if (cell.value !== null && cell.value !== undefined) cell.numFmt = '0%';
    });

    wsSummary.getColumn(1).width = 16;
    wsSummary.getColumn(2).width = 10;
    const lastSummaryCol = 2 + (numRoles + 1) * 4 + 2 + numRoles + 1;
    for (let i = 3; i <= lastSummaryCol; i++) wsSummary.getColumn(i).width = 12;

    // ==========================================
    // SHEET 2: STATUS
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');

    wsStatus.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'MAIN ROUND DATE', key: 'date', width: 16 },
      { header: 'REGION', key: 'region', width: 10 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'DEALER CODE', key: 'dealer_code', width: 18 },
      { header: 'Dealer City', key: 'city', width: 18 },
      { header: 'DEALER NAME', key: 'dealer_name', width: 40 },
      { header: 'NAME', key: 'name', width: 28 },
      { header: 'Eligible', key: 'role', width: 15 },
      { header: 'Trainer Name', key: 'trainer_name', width: 22 },
      { header: 'Agency', key: 'agency', width: 12 },
      { header: 'Time From', key: 'time_from', width: 12 },
      { header: 'Time To', key: 'time_to', width: 12 },
      { header: 'Time Slots Completed', key: 'slot_completed', width: 20 },
      { header: 'Appeared Status', key: 'appeared_status', width: 18 },
      { header: 'Certified Status', key: 'cert_status', width: 18 }
    ];

    const hRow = wsStatus.getRow(1);
    hRow.height = 30;
    hRow.eachCell(cell => {
      cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    enriched.forEach((p, idx) => {
      const row = wsStatus.addRow({
        sno: idx + 1,
        date: toExcelDateOnly(date),
        region: p.region,
        mpin: Number(p.mpin),
        dealer_code: p.dealer_code,
        city: p.city,
        dealer_name: p.dealer_name,
        name: p.name,
        role: p.role,
        trainer_name: p.trainer_name || '—',
        agency: p.agency || '—',
        time_from: p.time_from,
        time_to: p.time_to,
        slot_completed: p.slotCompleted ? 'Yes' : '',
        appeared_status: p.isAppeared ? 'Appeared' : 'Not Appeared',
        cert_status: p.certStatusStr
      });

      row.eachCell({ includeEmpty: true }, cell => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });

      row.getCell('date').numFmt = 'dd-mmm-yy';
      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('city').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    // ==========================================
    // SEND RESPONSE
    // ==========================================

    // 1. Get Level from the participants data
    const level = participants[0]?.level || 'L1';

    // 2. Format the frontend Date from the YYYY-MM-DD query param
    const [yearNum, monthNum, dayNum] = date.split('-').map(Number);

    const getSuffix = (d) => {
      if (d > 3 && d < 21) return 'th';
      switch (d % 10) {
        case 1: return 'st';
        case 2: return 'nd';
        case 3: return 'rd';
        default: return 'th';
      }
    };

    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const formattedDate = `${dayNum}${getSuffix(dayNum)} ${monthNames[monthNum - 1]} ${yearNum}`;

    // 3. Format API Hit Time from the 'now' variable (e.g., "1.50 PM")
    let hours = now.getHours();
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12;
    const formattedTime = `${hours}.${minutes} ${ampm}`;

    // 4. Build the final filename
    const filename = `Main Round ${level}_Status-${formattedDate} till ${formattedTime}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportArenaDailyReport]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};
exports.exportArenaOverallAttendance = async (req, res) => {
  try {
    // No query params needed - use today's date automatically
    const today = new Date();
    // UTC date-only "today" for reliable date comparisons with DATE columns
    const todayUTC = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));

    // Helper: convert any DATE value (JS Date from mysql2, or 'YYYY-MM-DD' string)
    // into a UTC-midnight Date so ExcelJS serializes the correct calendar day.
    const toExcelDateOnly = (val) => {
      if (!val) return null;
      if (val instanceof Date) {
        return new Date(Date.UTC(val.getFullYear(), val.getMonth(), val.getDate()));
      }
      const s = String(val).slice(0, 10);
      const [y, m, d] = s.split('-').map(Number);
      if (!y || !m || !d) return null;
      return new Date(Date.UTC(y, m - 1, d));
    };

    // Fetch ALL Arena data
    const [participants] = await pool.query(
      `SELECT 
          p.*,
          d.round_status,
          t.name          AS faculty,
          t.agency,
          t.base_location
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers  t ON t.username = p.trainer_id
       WHERE (p.project_name = 'Arena'
              OR p.project_name IN ('Arena L1', 'Arena L2')
              OR p.project_name LIKE 'Arena%')
       ORDER BY p.date DESC, p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      []
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found' });
    }

    const wb = new ExcelJS.Workbook();

    const buildSheet = (sheetName, eligibleHeader, levelRows) => {
      const ws = wb.addWorksheet(sheetName);

      ws.columns = [
        { header: 'S.NO.',            key: 'sno',           width: 8 },
        { header: 'Level',            key: 'level',         width: 8 },
        { header: 'REGION',           key: 'region',        width: 10 },
        { header: 'MSPIN',            key: 'mpin',          width: 15 },
        { header: 'DEALER CODE',      key: 'dealer_code',   width: 18 },
        { header: 'Dealer City',      key: 'city',          width: 18 },
        { header: 'DEALER NAME',      key: 'dealer_name',   width: 40 },
        { header: 'NAME',             key: 'name',          width: 28 },
        { header: eligibleHeader,     key: 'eligible',      width: 16 },
        { header: 'Date',             key: 'date',          width: 14 },
        { header: 'Agency',           key: 'agency',        width: 12 },
        { header: 'Faculty',          key: 'faculty',       width: 22 },
        { header: 'Base location',    key: 'base_location', width: 20 },
        { header: 'Time From',        key: 'time_from',     width: 12 },
        { header: 'Time To',          key: 'time_to',       width: 12 },
        { header: 'Attendance',       key: 'attendance',    width: 18 }
      ];

      const headerRow = ws.getRow(1);
      headerRow.height = 30;
      headerRow.eachCell(cell => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = {
          top: { style: 'thin' }, left: { style: 'thin' },
          bottom: { style: 'thin' }, right: { style: 'thin' }
        };
      });

      levelRows.forEach((p, idx) => {
        const participantDate = toExcelDateOnly(p.date);

        const appeared = ['Completed', 'In Progress'].includes(p.round_status);

        let attendanceStatus;
        if (appeared) {
          attendanceStatus = 'Appeared';
        } else if (participantDate && participantDate > todayUTC) {
          attendanceStatus = 'Pending';
        } else {
          attendanceStatus = 'Absent';
        }

        const row = ws.addRow({
          sno:           idx + 1,
          level:         p.level,
          region:        p.region,
          mpin:          Number(p.mpin),
          dealer_code:   p.dealer_code,
          city:          p.city,
          dealer_name:   p.dealer_name,
          name:          p.name,
          eligible:      p.role || '',
          date:          participantDate,
          agency:        p.agency || '—',
          faculty:       p.faculty || '—',
          base_location: p.base_location || '—',
          time_from:     p.time_from,
          time_to:       p.time_to,
          attendance:    attendanceStatus
        });

        row.eachCell({ includeEmpty: true }, cell => {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
          cell.border = {
            top: { style: 'thin' }, left: { style: 'thin' },
            bottom: { style: 'thin' }, right: { style: 'thin' }
          };
        });

        row.getCell('dealer_name').alignment   = { vertical: 'middle', horizontal: 'left' };
        row.getCell('name').alignment          = { vertical: 'middle', horizontal: 'left' };
        row.getCell('city').alignment          = { vertical: 'middle', horizontal: 'left' };
        row.getCell('faculty').alignment       = { vertical: 'middle', horizontal: 'left' };
        row.getCell('base_location').alignment = { vertical: 'middle', horizontal: 'left' };

        if (row.getCell('date').value) {
          row.getCell('date').numFmt = 'dd-mmm-yy';
        }
      });

      ws.views = [{ state: 'frozen', ySplit: 1 }];
      ws.autoFilter = { from: 'A1', to: `P${levelRows.length + 1}` };
    };

    const l1Rows = participants.filter(p => p.level === 'L1');
    const l2Rows = participants.filter(p => p.level === 'L2');

    if (l1Rows.length) {
      buildSheet('L1_Eligible', 'L1_Eligible', l1Rows);
    }
    if (l2Rows.length) {
      buildSheet('L2_Eligible', 'L2_Eligible', l2Rows);
    }
    if (!l1Rows.length && !l2Rows.length) {
      buildSheet('Arena', 'Eligible', participants);
    }

    const filename = `Arena MasterFile_Sales Contest Attendance Status.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportArenaOverallAttendance]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};
exports.exportArenaOverallResult = async (req, res) => {
  try {
    const { project } = req.query;

    if (!project) {
      return res.status(400).json({ success: false, error: 'Project query parameter is required' });
    }

    // --- 1. FETCH DATA SEPARATELY TO PREVENT DATA LOSS ---
    
    const [r1Data] = await pool.query(
      `SELECT region, role AS eligible, appeared_status AS r1_appeared 
       FROM round_1 
       WHERE project_name = ?`, 
      [project]
    );

    const [mainData] = await pool.query(
      `SELECT p.region, p.role AS eligible, 
              IFNULL(d.marks, 0) AS main_round, 
              d.status AS main_cert_status, 
              d.round_status AS main_round_status
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       WHERE p.project_name = ?`, 
      [project]
    );

    const [participants] = await pool.query(
      `SELECT p.date AS main_round_date,   -- CHANGED TO USE p.date directly
              p.region AS region, 
              p.mpin, p.dealer_code, p.city AS dealer_city,
              p.dealer_name, p.name, p.role AS eligible,  p.level,
              r1.appeared_status AS r1_appeared,
              CASE WHEN d.round_status IN ('Completed', 'In Progress') THEN 'Appeared' ELSE 'Not Appeared' END AS appeared_status,
              IFNULL(d.marks, 0) AS main_round,
              CASE WHEN d.status = 'Pass' THEN 'Yes' ELSE 'No' END AS certified_status
       FROM participants p
       LEFT JOIN round_1 r1 ON r1.mpin = p.mpin
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       WHERE p.project_name = ?
       ORDER BY p.date DESC, p.region, p.mpin`,
      [project]
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found for this project' });
    }

    const wb = new ExcelJS.Workbook();
    
    const roles = [...new Set([...r1Data.map(r => r.eligible), ...mainData.map(r => r.eligible)].filter(Boolean))].sort();
    const numRoles = roles.length;

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');

    const header1 = [
      'REGION', 
      'Eligible (R1)', ...Array(numRoles).fill(''),
      'R1 Appeared', ...Array(numRoles).fill(''),
      'Eligible Main Round', ...Array(numRoles).fill(''),
      'Appeared Main Round', ...Array(numRoles).fill(''),
      'Certified Main Round', ...Array(numRoles).fill(''),
      'Certified % From Appeared', 'Certified % from R1 Eligible'
    ];

    const header2 = [
      '', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', '', ''
    ];

    wsSummary.addRow(header1);
    wsSummary.addRow(header2);

    wsSummary.mergeCells('A1:A2');
    let col = 2;
    for(let i=0; i<5; i++) { wsSummary.mergeCells(1, col, 1, col + numRoles); col += numRoles + 1; }
    wsSummary.mergeCells(1, col, 2, col); col += 1;
    wsSummary.mergeCells(1, col, 2, col);

    [1, 2].forEach(rowNum => {
      wsSummary.getRow(rowNum).eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      });
    });

    const regions = [...new Set([...r1Data.map(r => r.region), ...mainData.map(r => r.region)])].filter(Boolean).sort();

    let gt = Array(5).fill().map(() => Array(numRoles).fill(0));
    let gtT = Array(5).fill(0);

    const summaryRows = [];

    regions.forEach(region => {
      const r1Rows = r1Data.filter(r => r.region === region);
      const mRows = mainData.filter(r => r.region === region);

      const eligR1 = roles.map(role => r1Rows.filter(r => r.eligible === role).length);
      const appR1 = roles.map(role => r1Rows.filter(r => r.eligible === role && r.r1_appeared === 'Appeared').length);
      const eligMain = roles.map(role => mRows.filter(r => r.eligible === role).length);
      const appMain = roles.map(role => mRows.filter(r => r.eligible === role && ['Completed', 'In Progress'].includes(r.main_round_status)).length);
      const certMain = roles.map(role => mRows.filter(r => r.eligible === role && r.main_cert_status === 'Pass').length);

      const totEligR1 = eligR1.reduce((a, b) => a + b, 0);
      const totAppR1 = appR1.reduce((a, b) => a + b, 0);
      const totEligMain = eligMain.reduce((a, b) => a + b, 0);
      const totAppMain = appMain.reduce((a, b) => a + b, 0);
      const totCert = certMain.reduce((a, b) => a + b, 0);

      [eligR1, appR1, eligMain, appMain, certMain].forEach((arr, i) => {
        arr.forEach((v, j) => gt[i][j] += v);
        gtT[i] += arr.reduce((a,b)=>a+b, 0);
      });

      summaryRows.push([
        region,
        ...eligR1, totEligR1,
        ...appR1, totAppR1,
        ...eligMain, totEligMain,
        ...appMain, totAppMain,
        ...certMain, totCert,
        totAppMain > 0 ? totCert / totAppMain : 0,
        totEligR1 > 0 ? totCert / totEligR1 : 0
      ]);
    });

    summaryRows.push([
      'Grand Total',
      ...gt[0], gtT[0],
      ...gt[1], gtT[1],
      ...gt[2], gtT[2],
      ...gt[3], gtT[3],
      ...gt[4], gtT[4],
      gtT[3] > 0 ? gtT[4] / gtT[3] : 0,
      gtT[0] > 0 ? gtT[4] / gtT[0] : 0
    ]);

    summaryRows.forEach((data, idx) => {
      const r = wsSummary.addRow(data);
      const isGrand = idx === summaryRows.length - 1;
      r.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (isGrand) cell.font = { bold: true };
        
        if (colNum >= 2 + (numRoles + 1) * 5) {
          cell.numFmt = '0%';
        }
      });
    });

    // ==========================================
    // SHEET 2: STATUS (Detailed)
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');
    
    wsStatus.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'MAIN ROUND DATE', key: 'main_round_date', width: 18 },
      { header: 'REGION', key: 'region', width: 10 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'DEALER CODE', key: 'dealer_code', width: 15 },
      { header: 'Dealer City', key: 'dealer_city', width: 18 },
      { header: 'DEALER NAME', key: 'dealer_name', width: 45 },
      { header: 'NAME', key: 'name', width: 25 },
      { header: 'Eligible', key: 'eligible', width: 18 },
      { header: 'Status', key: 'appeared_status', width: 18 },
      { header: 'Main Round', key: 'main_round', width: 12 },
      { header: 'Certified Status', key: 'certified_status', width: 18 }
    ];

    const hRow = wsStatus.getRow(1);
    hRow.height = 30;
    hRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    participants.forEach((r, idx) => {
      const isAppeared = r.appeared_status === 'Appeared';
      const displayScore = isAppeared ? Number(r.main_round): '';
      const displayCertified = isAppeared ? r.certified_status : '';

      const row = wsStatus.addRow({
        sno: idx + 1,
        main_round_date: r.main_round_date ? new Date(r.main_round_date) : '',
        region: r.region, mpin: Number(r.mpin), dealer_code: r.dealer_code, dealer_city: r.dealer_city,
        dealer_name: r.dealer_name, name: r.name, eligible: r.eligible,
        appeared_status: r.appeared_status, main_round: displayScore, certified_status: displayCertified
      });

      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });

      if (row.getCell('main_round_date').value) row.getCell('main_round_date').numFmt = 'dd-mmm-yy';
      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
    });
 console.log("First Participant Data:", participants[0]);
    // ✅ Get Level from the participants table
  const level = participants[0]?.level ;

    // ✅ Construct filename
    const filename = `Main Round Result_Result_Arena Contest Nov'26 ${level}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    
    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportArenaOverallResult]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportArenaWinnerSummary = async (req, res) => {
  try {
    const { project } = req.query;

    if (!project) {
      return res.status(400).json({ success: false, error: 'Project query parameter is required' });
    }

    const [r1Data] = await pool.query(
      `SELECT region, role AS eligible, appeared_status AS r1_appeared 
       FROM round_1 
       WHERE project_name = ?`, 
      [project]
    );

    const [mainData] = await pool.query(
      `SELECT p.region, p.role AS eligible, 
              d.status AS main_cert_status, 
              d.round_status AS main_round_status
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       WHERE p.project_name = ?`, 
      [project]
    );

    const [winnerData] = await pool.query(
      `SELECT 
          p.date AS main_round_date,
          p.region, p.mpin, p.dealer_code, p.city AS dealer_city,
          p.dealer_name, p.name, p.role AS eligible,p.level,
          r1.category_score, r1.total_r1,
          IFNULL(d.marks, 0) AS main_round,
          d.status AS cert_status,
          d.round_status AS main_round_status
       FROM participants p
       LEFT JOIN round_1 r1 ON r1.mpin = p.mpin
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       WHERE p.project_name = ?
       ORDER BY p.date DESC, p.region, p.mpin`,
      [project]
    );

    if (!winnerData.length) {
      return res.status(404).json({ success: false, error: 'No data found for this project' });
    }

    const wb = new ExcelJS.Workbook();
    
    const roles = [...new Set([...r1Data.map(r => r.eligible), ...mainData.map(r => r.eligible), ...winnerData.map(r => r.eligible)].filter(Boolean))].sort();
    const numRoles = roles.length;

    // Collect dynamic category columns from ANY row that has category_score
    const allCategories = new Set();
    winnerData.forEach(r => {
      if (r.category_score) {
        try {
          const json = typeof r.category_score === 'string' ? JSON.parse(r.category_score) : r.category_score;
          if (json) Object.keys(json).forEach(k => allCategories.add(k));
        } catch (e) {}
      }
    });
    
    const catOrder = ['Product', 'Advance Technology', 'VAS', 'Soft Skills'];
    const dynamicCategories = Array.from(allCategories).sort((a, b) => {
      const idxA = catOrder.indexOf(a) !== -1 ? catOrder.indexOf(a) : 999;
      const idxB = catOrder.indexOf(b) !== -1 ? catOrder.indexOf(b) : 999;
      return idxA - idxB;
    });

    // ==========================================================
    // FIX: Parse category_score + total_r1 for ALL participants,
    //       not only those who appeared in the main round.
    // ==========================================================
    const parsedWinnerData = winnerData.map(r => {
      const isAppeared = ['Completed', 'In Progress'].includes(r.main_round_status);

      let scoreObj = {};
      if (r.category_score) {
        try {
          scoreObj = typeof r.category_score === 'string'
            ? JSON.parse(r.category_score)
            : r.category_score;
        } catch (e) {}
      }

      const row = {
        ...r,
        isAppeared,
        main_round: Number(r.main_round) || 0,
        total_r1: Number(r.total_r1) || 0,          // <-- always kept
      };

      dynamicCategories.forEach(cat => {
        row[cat] = scoreObj[cat] !== undefined ? Number(scoreObj[cat]) : 0; // <-- always filled
      });

      return row;
    });

    parsedWinnerData.sort((a, b) => {
      if (a.region !== b.region) return a.region.localeCompare(b.region);
      if (a.eligible !== b.eligible) return a.eligible.localeCompare(b.eligible);

      // Appeared participants ranked first
      if (a.isAppeared !== b.isAppeared) return a.isAppeared ? -1 : 1;
      if (!a.isAppeared) return a.mpin.localeCompare(b.mpin);

      if (b.main_round !== a.main_round) return b.main_round - a.main_round;
      if (b.total_r1 !== a.total_r1) return b.total_r1 - a.total_r1;
      for (const cat of dynamicCategories) {
        if (b[cat] !== a[cat]) return b[cat] - a[cat];
      }
      return 0;
    });

    let currentTier = 1;
    let lastRow = null;

    parsedWinnerData.forEach((row) => {
      if (!row.isAppeared) {
        row.Rank = '';
        return;
      }

      if (!lastRow || lastRow.region !== row.region || lastRow.eligible !== row.eligible) {
        currentTier = 1;
      } else {
        let isTie = true;
        if (lastRow.main_round !== row.main_round) isTie = false;
        else if (lastRow.total_r1 !== row.total_r1) isTie = false;
        else {
          for (const cat of dynamicCategories) {
            if (lastRow[cat] !== row[cat]) { isTie = false; break; }
          }
        }
        if (!isTie) currentTier++;
      }
      
      row.Rank = currentTier <= 3 ? currentTier : '';
      lastRow = row;
    });

    // ==========================================
    // SHEET 1: SUMMARY (unchanged)
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');
    const header1 = [
      'REGION', 'Eligible (R1)', ...Array(numRoles).fill(''), 'R1 Appeared', ...Array(numRoles).fill(''),
      'Eligible Main Round', ...Array(numRoles).fill(''), 'Appeared Main Round', ...Array(numRoles).fill(''),
      'Certified Main Round', ...Array(numRoles).fill(''), 'Certified % From Appeared', 'Certified % from R1 Eligible'
    ];
    const header2 = [
      '', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', ...roles, 'Total', '', ''
    ];

    wsSummary.addRow(header1);
    wsSummary.addRow(header2);

    wsSummary.mergeCells('A1:A2');
    let col = 2;
    for (let i = 0; i < 5; i++) { wsSummary.mergeCells(1, col, 1, col + numRoles); col += numRoles + 1; }
    wsSummary.mergeCells(1, col, 2, col); col += 1;
    wsSummary.mergeCells(1, col, 2, col);

    [1, 2].forEach(rowNum => {
      wsSummary.getRow(rowNum).eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10 };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      });
    });

    const regions = [...new Set([...r1Data.map(r => r.region), ...mainData.map(r => r.region)])].filter(Boolean).sort();
    let gt = Array(5).fill().map(() => Array(numRoles).fill(0));
    let gtT = Array(5).fill(0);
    const summaryRows = [];

    regions.forEach(region => {
      const r1Rows = r1Data.filter(r => r.region === region);
      const mRows  = mainData.filter(r => r.region === region);

      const eligR1    = roles.map(role => r1Rows.filter(r => r.eligible === role).length);
      const appR1     = roles.map(role => r1Rows.filter(r => r.eligible === role && r.r1_appeared === 'Appeared').length);
      const eligMain  = roles.map(role => mRows.filter(r => r.eligible === role).length);
      const appMain   = roles.map(role => mRows.filter(r => r.eligible === role && ['Completed', 'In Progress'].includes(r.main_round_status)).length);
      const certMain  = roles.map(role => mRows.filter(r => r.eligible === role && r.main_cert_status === 'Pass').length);

      const totEligR1   = eligR1.reduce((a, b) => a + b, 0);
      const totAppR1    = appR1.reduce((a, b) => a + b, 0);
      const totEligMain = eligMain.reduce((a, b) => a + b, 0);
      const totAppMain  = appMain.reduce((a, b) => a + b, 0);
      const totCert     = certMain.reduce((a, b) => a + b, 0);

      [eligR1, appR1, eligMain, appMain, certMain].forEach((arr, i) => {
        arr.forEach((v, j) => gt[i][j] += v);
        gtT[i] += arr.reduce((a, b) => a + b, 0);
      });

      summaryRows.push([
        region, ...eligR1, totEligR1, ...appR1, totAppR1, ...eligMain, totEligMain,
        ...appMain, totAppMain, ...certMain, totCert,
        totAppMain > 0 ? totCert / totAppMain : 0,
        totEligR1 > 0 ? totCert / totEligR1 : 0
      ]);
    });

    summaryRows.push([
      'Grand Total', ...gt[0], gtT[0], ...gt[1], gtT[1], ...gt[2], gtT[2], ...gt[3], gtT[3], ...gt[4], gtT[4],
      gtT[3] > 0 ? gtT[4] / gtT[3] : 0,
      gtT[0] > 0 ? gtT[4] / gtT[0] : 0
    ]);

    summaryRows.forEach((data, idx) => {
      const r = wsSummary.addRow(data);
      const isGrand = idx === summaryRows.length - 1;
      r.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (isGrand) cell.font = { bold: true };
        if (colNum >= 2 + (numRoles + 1) * 5) cell.numFmt = '0%';
      });
    });

    // ==========================================
    // SHEET 2: WINNER SUMMARY
    // ==========================================
    const wsWinner = wb.addWorksheet('Winner Summary');

    wsWinner.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'MAIN ROUND DATE', key: 'date', width: 18 },
      { header: 'REGION', key: 'region', width: 10 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'DEALER CODE', key: 'dealer_code', width: 15 },
      { header: 'Dealer City', key: 'dealer_city', width: 18 },
      { header: 'DEALER NAME', key: 'dealer_name', width: 40 },
      { header: 'NAME', key: 'name', width: 25 },
      { header: 'Eligible', key: 'eligible', width: 18 },
      { header: 'Appeared Status', key: 'appeared_status', width: 18 },
      ...dynamicCategories.map(cat => ({ header: cat, key: cat, width: 15 })),
      { header: 'Total-R1', key: 'total_r1', width: 12 },
      { header: 'R3+R2', key: 'main_round', width: 14 },
      { header: 'Certified Status', key: 'certified_status', width: 18 },
      { header: 'Rank', key: 'rank', width: 10 }
    ];

    const hRow2 = wsWinner.getRow(1);
    hRow2.height = 30;
    hRow2.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    parsedWinnerData.forEach((r, idx) => {
      const rowData = {
        sno: idx + 1,
        date: r.main_round_date ? new Date(r.main_round_date) : '',
        region: r.region,
        mpin: Number(r.mpin),
        dealer_code: r.dealer_code,
        dealer_city: r.dealer_city,
        dealer_name: r.dealer_name,
        name: r.name,
        eligible: r.eligible,
        appeared_status: r.isAppeared ? 'Appeared' : 'Not Appeared',
        total_r1: r.total_r1,                                               // R1 always shown
        main_round: r.isAppeared ? r.main_round : '',                       // empty for not appeared
        certified_status: r.isAppeared ? (r.cert_status === 'Pass' ? 'Yes' : 'No') : '',
        rank: r.Rank
      };

      dynamicCategories.forEach(cat => {
        rowData[cat] = r[cat] !== undefined ? r[cat] : '';                  // R1 category always shown
      });

      const row = wsWinner.addRow(rowData);

      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });

      if (row.getCell('date').value) row.getCell('date').numFmt = 'dd-mmm-yy';
      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment        = { vertical: 'middle', horizontal: 'left' };
    });

   const level = winnerData[0]?.level || 'L1';

// ✅ Construct dynamic filename
const filename = `Main Round Result_Arena Contest Nov'26 ${level} - Winner List.xlsx`;

res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportArenaWinnerSummary]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getArenaFilters = async (req, res) => {
  try {
    const { project } = req.query;

    // If no project selected → return list of distinct projects
    if (!project) {
      const [projects] = await pool.query(
        `SELECT DISTINCT project_name
         FROM participants
         WHERE project_name IS NOT NULL
         AND project_name LIKE 'Arena%'
         ORDER BY project_name`
      );

      return res.json({
        success: true,
        projects: projects.map(p => p.project_name)
      });
    }

    // If project given → return distinct dates for that project
    const [dates] = await pool.query(
      `SELECT DISTINCT date
       FROM participants
       WHERE project_name = ?
         AND date IS NOT NULL
       ORDER BY date DESC`,
      [project]
    );

    return res.json({
      success: true,
      project,
      dates: dates.map(d => d.date)
    });

  } catch (err) {
    console.error('[getArenaFilters]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportTVMorning = async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) return res.status(400).json({ success: false, error: 'Date is required' });

    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

    // ==========================================
    // 1. FETCH DATA
    // ==========================================
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, 
              t.name AS trainer_name, t.agency
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.date = ? AND p.project_name IN (?)
       ORDER BY p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [date, projects]
    );

    if (!participants.length) return res.status(404).json({ success: false, error: 'No data found' });

    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );

    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score !== null ? Number(r.score) : null;
    });

    // ==========================================
    // 1.b FETCH ROUND CONFIG
    // ==========================================
    const [configs] = await pool.query(
      `SELECT project_name, rounds FROM project_round_config WHERE project_name IN (?)`,
      [projects]
    );

    const projectRounds = {};
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
    });

    // Group projects that share the same round set
    const roundColumnGroups = [];
    const groupByKey = {};
    Object.entries(projectRounds).forEach(([proj, rList]) => {
      if (!rList || !rList.length) return;
      const key = rList.join('|');
      if (!groupByKey[key]) {
        groupByKey[key] = { label: [], rounds: rList };
        roundColumnGroups.push(groupByKey[key]);
      }
      groupByKey[key].label.push(proj);
    });
    roundColumnGroups.forEach(g => { g.label = g.label.join('+'); });

    const allRoundCols = roundColumnGroups.flatMap(g => g.rounds);
    const totalRoundCols = allRoundCols.length;

    // ==========================================
    // 2. WORKBOOK 1: MAIN ROUND REPORT
    // ==========================================
    const wbMorning = new ExcelJS.Workbook();

    // --- SHEET 1: SUMMARY ---
    const wsSummary = wbMorning.addWorksheet('Summary');
    const roles = [...new Set(participants.map(p => p.role).filter(Boolean))].sort();

    const buildSummaryBlock = (title, data) => {
      wsSummary.addRow([title]);
      wsSummary.mergeCells(wsSummary.lastRow.number, 1, wsSummary.lastRow.number, 20);
      wsSummary.lastRow.font = { bold: true, size: 12 };

      const hr1 = [
        'MAIN ROUND DATE', 'REGION',
        'Mapped', ...Array(roles.length - 1).fill(''), 'Total',
        'Appeared', ...Array(roles.length - 1).fill(''), 'Total', 'Appeared %',
        'Certified', ...Array(roles.length - 1).fill(''), 'Total', 'Certified % from Appeared'
      ];
      wsSummary.addRow(hr1);

      const hr2 = ['', '', ...roles, 'Total', ...roles, 'Total', '', ...roles, 'Total', ''];
      wsSummary.addRow(hr2);

      const startRow = wsSummary.lastRow.number - 1;
      wsSummary.mergeCells(startRow, 1, startRow + 1, 1);
      wsSummary.mergeCells(startRow, 2, startRow + 1, 2);

      let colIdx = 3;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow + 1, colIdx); colIdx += 1;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow + 1, colIdx);

      [startRow, startRow + 1].forEach(rNum => {
        wsSummary.getRow(rNum).eachCell({ includeEmpty: true }, (cell) => {
          cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });
      });

      const regions = [...new Set(data.map(p => p.region).filter(Boolean))].sort();
      let gtMapped = Array(roles.length).fill(0), gtMappedT = 0;
      let gtApp = Array(roles.length).fill(0), gtAppT = 0;
      let gtCert = Array(roles.length).fill(0), gtCertT = 0;
      const dataRows = [];

      regions.forEach(reg => {
        const rRows = data.filter(p => p.region === reg);
        const mapped = roles.map(role => rRows.filter(p => p.role === role).length);
        const app = roles.map(role => rRows.filter(p => p.role === role && ['Completed', 'In Progress'].includes(p.round_status)).length);
        const cert = roles.map(role => rRows.filter(p => p.role === role && p.cert_status === 'Pass').length);

        const tMap = mapped.reduce((a, b) => a + b, 0);
        const tApp = app.reduce((a, b) => a + b, 0);
        const tCert = cert.reduce((a, b) => a + b, 0);

        mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += tMap;
        app.forEach((v, i) => gtApp[i] += v); gtAppT += tApp;
        cert.forEach((v, i) => gtCert[i] += v); gtCertT += tCert;

        dataRows.push([new Date(date), reg, ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : null]);
      });

      dataRows.push(['Grand Total', '', ...gtMapped, gtMappedT, ...gtApp, gtAppT, gtMappedT > 0 ? gtAppT / gtMappedT : 0, ...gtCert, gtCertT, gtAppT > 0 ? gtCertT / gtAppT : null]);

      dataRows.forEach((rData, idx) => {
        const r = wsSummary.addRow(rData);
        const isGrand = idx === dataRows.length - 1;
        r.eachCell({ includeEmpty: true }, (cell, c) => {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
          if (isGrand) cell.font = { bold: true };
          if (c === 1) cell.numFmt = 'dd-mmm-yy';

          const appPctIdx = 3 + (roles.length + 1) * 2;
          const certPctIdx = 3 + (roles.length + 1) * 3 + 1;
          if (c === appPctIdx) { if (cell.value === 0) cell.value = '#DIV/0!'; else cell.numFmt = '0%'; }
          if (c === certPctIdx) { if (cell.value === null) cell.value = '#DIV/0!'; else cell.numFmt = '0%'; }
        });
      });
      wsSummary.addRow([]); wsSummary.addRow([]);
    };

    buildSummaryBlock('Overall', participants);
    if (participants.filter(p => p.level === 'L1').length) buildSummaryBlock('L1', participants.filter(p => p.level === 'L1'));
    if (participants.filter(p => p.level === 'L2').length) buildSummaryBlock('L2', participants.filter(p => p.level === 'L2'));

    // --- SHEET 2: STATUS ---
    const wsStatus = wbMorning.addWorksheet('Status');
    const baseCols = ['Level', 'REGION', 'MSPIN', 'DEALER_CD_FOR_CD', 'DEALER_NAME', 'CITY', 'CHANNEL', 'NAME', 'DESG', 'Trainer Name', 'Agency', 'From Time', 'To Time'];
    const tailCols = ['Total', 'Overall Total', 'Percentage', 'Attendance Status', 'Certified'];

    const baseLen = baseCols.length;
    const tailStart = baseLen + totalRoundCols + 1;
    const tailEnd = tailStart + tailCols.length - 1;

    const baseWidths = [8, 8, 14, 15, 35, 15, 12, 25, 12, 22, 10, 12, 12];
    baseWidths.forEach((w, i) => { wsStatus.getColumn(i + 1).width = w; });
    for (let i = baseLen + 1; i <= tailEnd; i++) wsStatus.getColumn(i).width = 12;

    const hr1 = [...baseCols];
    roundColumnGroups.forEach(g => {
      hr1.push(g.label, ...Array(g.rounds.length - 1).fill(''));
    });
    hr1.push(...tailCols);

    wsStatus.addRow(hr1);
    wsStatus.addRow([...Array(baseLen).fill(''), ...allRoundCols, ...Array(tailCols.length).fill('')]);

    let roundColStart = baseLen + 1;
    roundColumnGroups.forEach(g => {
      if (g.rounds.length > 1) {
        wsStatus.mergeCells(1, roundColStart, 1, roundColStart + g.rounds.length - 1);
      }
      roundColStart += g.rounds.length;
    });
    for (let c = 1; c <= baseLen; c++) wsStatus.mergeCells(1, c, 2, c);
    for (let c = tailStart; c <= tailEnd; c++) wsStatus.mergeCells(1, c, 2, c);

    [1, 2].forEach(rowNum => {
      wsStatus.getRow(rowNum).eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    participants.forEach(p => {
      const rm = roundMap[p.mpin] || {};
      const pRounds = projectRounds[p.project_name] || [];

      const scores = allRoundCols.map(rName =>
        pRounds.includes(rName) && rm[rName] !== undefined && rm[rName] !== null ? Number(rm[rName]) : ''
      );

      const total = scores.filter(v => typeof v === 'number').reduce((a, b) => a + b, 0);
      const appeared = ['Completed', 'In Progress'].includes(p.round_status);

      const row = wsStatus.addRow([
        p.level, p.region, Number(p.mpin), p.dealer_code, p.dealer_name, p.city, p.channel,
        p.name, p.role, p.trainer_name || '—', p.agency || '—', p.time_from, p.time_to,
        ...scores, Number(total), 150, total / 150,
        appeared ? 'Appeared' : 'Not Appeared',
        appeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : ''
      ]);

      row.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (colNum === tailStart + 2) cell.numFmt = '0%';
      });
      row.getCell(5).alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell(8).alignment = { vertical: 'middle', horizontal: 'left' };
    });

    const buffer1 = await wbMorning.xlsx.writeBuffer();

    // ==========================================
    // 3. WORKBOOK 2: ATTENDANCE REPORT
    // ==========================================
    const wbAttendance = new ExcelJS.Workbook();
    const wsAttendance = wbAttendance.addWorksheet('Attendance');

    wsAttendance.columns = [
      { header: 'S.N', key: 'sno', width: 8 },
      { header: 'Region', key: 'region', width: 10 },
      { header: 'Dealer_Name', key: 'dealer_name', width: 35 },
      { header: 'Dealer_Code', key: 'dealer_code', width: 15 },
      { header: 'City', key: 'city', width: 18 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'Name', key: 'name', width: 25 },
      { header: 'JOB ROLE', key: 'role', width: 18 },
      { header: 'Level', key: 'level', width: 10 },
      { header: 'Trainer Name', key: 'trainer_name', width: 22 },
      { header: 'Agency', key: 'agency', width: 12 },
      { header: 'Date', key: 'date', width: 15 },
      { header: 'From Time', key: 'time_from', width: 12 },
      { header: 'To Time', key: 'time_to', width: 12 },
      { header: 'Attendance Status', key: 'attendance_status', width: 18 }
    ];

    const hRow = wsAttendance.getRow(1);
    hRow.height = 30;
    hRow.eachCell((cell) => {
      cell.font = { bold: true, size: 11, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    participants.forEach((p, idx) => {
      const appeared = ['Completed', 'In Progress'].includes(p.round_status);
      const row = wsAttendance.addRow({
        sno: idx + 1, region: p.region, dealer_name: p.dealer_name, dealer_code: p.dealer_code,
        city: p.city, mpin: Number(p.mpin), name: p.name, role: p.role, level: p.level,
        trainer_name: p.trainer_name || '—', agency: p.agency || '—', date: new Date(p.date),
        time_from: p.time_from, time_to: p.time_to, attendance_status: appeared ? 'Appeared' : 'Not Appeared'
      });
      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
      row.getCell('date').numFmt = 'dd-mmm-yy';
      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    const buffer2 = await wbAttendance.xlsx.writeBuffer();

    // ==========================================
    // 4. ZIP + SEND (UPDATED FILENAMES)
    // ==========================================
    const now = new Date();

    // Format Date (e.g., "15th_Sep" and "26th Sep '26")
    const getSuffix = (d) => {
      if (d > 3 && d < 21) return 'th';
      switch (d % 10) {
        case 1: return 'st';
        case 2: return 'nd';
        case 3: return 'rd';
        default: return 'th';
      }
    };
    const dateObj = new Date(date + 'T00:00:00');
    const day = dateObj.getDate();
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const month = monthNames[dateObj.getMonth()];
    const yearShort = String(dateObj.getFullYear()).slice(-2);

    const formattedDate1 = `${day}${getSuffix(day)}_${month}`;
    const formattedDate2 = `${day}${getSuffix(day)} ${month} '${yearShort}`;

    // Format API Hit Time (e.g., "11.20 AM")
    let hours = now.getHours();
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12; 
    const formattedHours = String(hours).padStart(2, '0');
    const formattedTime = `${formattedHours}.${minutes} ${ampm}`;

    const filename1 = `TV Main Round Status_${formattedDate1} till ${formattedTime}.xlsx`;
    const filename2 = `Sales Contest Main Round Report - ${formattedDate2} till ${formattedTime}.xlsx`;
    const zipFilename = `TV Reports_${formattedDate1}.zip`;

    const zip = new AdmZip();
    zip.addFile(filename1, Buffer.from(buffer1));
    zip.addFile(filename2, Buffer.from(buffer2));

    const zipBuffer = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
    res.send(zipBuffer);

  } catch (err) {
    console.error('[downloadBothTVReports]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportTVOverallAttendance = async (req, res) => {
  try {
    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

    // 1. Fetch all data for TV projects
    const [participants] = await pool.query(
      `SELECT 
          p.date, p.region, p.level, p.mpin, p.dealer_code, p.dealer_name, 
          p.city, p.channel, p.name, p.role AS desg, p.time_from, p.time_to,
          t.name AS trainer_name, t.agency,
          CASE 
            WHEN d.round_status IN ('Completed', 'In Progress') THEN 'Appeared'
            ELSE 'Absent'
          END AS attendance_status
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.project_name IN (?)
       ORDER BY p.date DESC, p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [projects]
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found' });
    }

    const wb = new ExcelJS.Workbook();

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');

    // Extract dynamic roles
    const roles = [...new Set(participants.map(p => p.desg).filter(Boolean))].sort();
    const numRoles = roles.length;

    // Header Row 1 & 2
    const header1 = [
      'MAIN ROUND DATE', 'REGION', 
      'Mapped', ...Array(numRoles - 1).fill(''), 'Total',
      'Appeared', ...Array(numRoles - 1).fill(''), 'Total',
      'Absent', ...Array(numRoles - 1).fill(''), 'Total',
      'Appeared %'
    ];

    const header2 = [
      '', '', 
      ...roles, 'Total',
      ...roles, 'Total',
      ...roles, 'Total',
      ''
    ];

    wsSummary.addRow(header1);
    wsSummary.addRow(header2);

    // Merge Headers
    wsSummary.mergeCells('A1:A2');
    wsSummary.mergeCells('B1:B2');

    let col = 3;
    wsSummary.mergeCells(1, col, 1, col + numRoles); col += numRoles + 1; // Mapped
    wsSummary.mergeCells(1, col, 1, col + numRoles); col += numRoles + 1; // Appeared
    wsSummary.mergeCells(1, col, 1, col + numRoles); col += numRoles + 1; // Absent
    wsSummary.mergeCells(1, col, 2, col); // Appeared %

    // Style Headers
    [1, 2].forEach(rowNum => {
      const r = wsSummary.getRow(rowNum);
      r.height = 30;
      r.eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    // Group Data by Date and Region
    const dateRegionGroups = [...new Set(participants.map(p => `${p.date}|${p.region}`))].sort();

    let gtMapped = Array(numRoles).fill(0), gtMappedT = 0;
    let gtApp = Array(numRoles).fill(0), gtAppT = 0;
    let gtAbs = Array(numRoles).fill(0), gtAbsT = 0;

    const summaryRows = [];

    dateRegionGroups.forEach(group => {
      const [dateStr, region] = group.split('|');
      const rRows = participants.filter(p => p.date === dateStr && p.region === region);

      const mapped = roles.map(role => rRows.filter(p => p.desg === role).length);
      const app = roles.map(role => rRows.filter(p => p.desg === role && p.attendance_status === 'Appeared').length);
      const abs = roles.map(role => rRows.filter(p => p.desg === role && p.attendance_status === 'Absent').length);

      const totMapped = mapped.reduce((a, b) => a + b, 0);
      const totApp = app.reduce((a, b) => a + b, 0);
      const totAbs = abs.reduce((a, b) => a + b, 0);

      mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += totMapped;
      app.forEach((v, i) => gtApp[i] += v); gtAppT += totApp;
      abs.forEach((v, i) => gtAbs[i] += v); gtAbsT += totAbs;

      const appPct = totMapped > 0 ? totApp / totMapped : 0;

      summaryRows.push([
        new Date(dateStr), region,
        ...mapped, totMapped,
        ...app, totApp,
        ...abs, totAbs,
        appPct
      ]);
    });

    // Grand Total Row
    const gtAppPct = gtMappedT > 0 ? gtAppT / gtMappedT : 0;
    summaryRows.push([
      'Grand Total', '',
      ...gtMapped, gtMappedT,
      ...gtApp, gtAppT,
      ...gtAbs, gtAbsT,
      gtAppPct
    ]);

    // Write Summary Data
    summaryRows.forEach((data, idx) => {
      const r = wsSummary.addRow(data);
      const isGrand = idx === summaryRows.length - 1;
      
      r.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        
        if (isGrand) cell.font = { bold: true };
        if (colNum === 1 && data[0] instanceof Date) cell.numFmt = 'dd-mmm-yy';
        
        // Format Appeared % column
        if (colNum === 3 + (numRoles + 1) * 3) {
          cell.numFmt = '0%';
        }
      });
    });

    // ==========================================
    // SHEET 2: STATUS
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');

    wsStatus.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'MAIN ROUND DATE', key: 'date', width: 18 },
      { header: 'Level', key: 'level', width: 8 },
      { header: 'REGION', key: 'region', width: 10 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'DEALER_CD_FOR_CD', key: 'dealer_code', width: 18 },
      { header: 'DEALER_NAME', key: 'dealer_name', width: 40 },
      { header: 'CITY', key: 'city', width: 18 },
      { header: 'CHANNEL', key: 'channel', width: 12 },
      { header: 'NAME', key: 'name', width: 25 },
      { header: 'DESG', key: 'desg', width: 15 },
      { header: 'Trainer Name', key: 'trainer_name', width: 22 },
      { header: 'Agency', key: 'agency', width: 10 },
      { header: 'From Time', key: 'time_from', width: 12 },
      { header: 'To Time', key: 'time_to', width: 12 },
      { header: 'Attendance Status', key: 'attendance_status', width: 18 }
    ];

    const hRow = wsStatus.getRow(1);
    hRow.height = 30;
    hRow.eachCell((cell) => {
      cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    participants.forEach((p, idx) => {
      const row = wsStatus.addRow({
        sno: idx + 1,
        date: new Date(p.date),
        level: p.level,
        region: p.region,
        mpin: Number(p.mpin), // ✅ FIXED: Cast to Number to remove green box
        dealer_code: p.dealer_code,
        dealer_name: p.dealer_name,
        city: p.city,
        channel: p.channel,
        name: p.name,
        desg: p.desg,
        trainer_name: p.trainer_name || '—',
        agency: p.agency || '—',
        time_from: p.time_from,
        time_to: p.time_to,
        attendance_status: p.attendance_status
      });

      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });

      row.getCell('date').numFmt = 'dd-mmm-yy';
      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    // ==========================================
    // 3. SEND RESPONSE
    // ==========================================
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="TV Main Round Attendance Status.xlsx"');
    
    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportTVOverallAttendance]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportTVOverallResult = async (req, res) => {
  try {
    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

    // 1. Fetch Participants
    // ✅ ADDED: d.percentage
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, 
              d.percentage,
              t.name AS trainer_name, t.agency
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.project_name IN (?)
       ORDER BY p.date DESC, p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [projects]
    );

    if (!participants.length) return res.status(404).json({ success: false, error: 'No data found' });

    // 2. Fetch Round Scores
    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );

    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score !== null ? Number(r.score) : null;
    });

    // 3. Fetch project_round_config
    const [configs] = await pool.query(
      `SELECT project_name, rounds FROM project_round_config WHERE project_name IN (?)`,
      [projects]
    );

    const projectRounds = {};
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
    });

    // 4. Group projects that share the same round set
    const roundColumnGroups = [];
    const groupByKey = {};
    Object.entries(projectRounds).forEach(([proj, rList]) => {
      if (!rList || !rList.length) return;
      const key = rList.join('|');
      if (!groupByKey[key]) {
        groupByKey[key] = { label: [], rounds: rList };
        roundColumnGroups.push(groupByKey[key]);
      }
      groupByKey[key].label.push(proj);
    });
    roundColumnGroups.forEach(g => { g.label = g.label.join('+'); });

    const allRoundCols = roundColumnGroups.flatMap(g => g.rounds);
    const totalRoundCols = allRoundCols.length;

    const wb = new ExcelJS.Workbook();

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');
    const roles = [...new Set(participants.map(p => p.role).filter(Boolean))].sort();

    const buildSummaryBlock = (title, data) => {
      wsSummary.addRow([title]);
      wsSummary.mergeCells(wsSummary.lastRow.number, 1, wsSummary.lastRow.number, 20);
      wsSummary.lastRow.font = { bold: true, size: 12 };

      const hr1 = [
        'REGION',
        'Mapped', ...Array(roles.length - 1).fill(''), 'Total',
        'Appeared', ...Array(roles.length - 1).fill(''), 'Total', 'Appeared %',
        'Certified', ...Array(roles.length - 1).fill(''), 'Total', 'Certified % from Appeared'
      ];
      const hr2 = [
        '',
        ...roles, 'Total',
        ...roles, 'Total', '',
        ...roles, 'Total', ''
      ];

      wsSummary.addRow(hr1);
      wsSummary.addRow(hr2);

      const startRow = wsSummary.lastRow.number - 1;
      wsSummary.mergeCells(startRow, 1, startRow + 1, 1);

      let colIdx = 2;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow + 1, colIdx); colIdx += 1;
      wsSummary.mergeCells(startRow, colIdx, startRow, colIdx + roles.length); colIdx += roles.length + 1;
      wsSummary.mergeCells(startRow, colIdx, startRow + 1, colIdx);

      [startRow, startRow + 1].forEach(rNum => {
        wsSummary.getRow(rNum).eachCell({ includeEmpty: true }, (cell) => {
          cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });
      });

      const regions = [...new Set(data.map(p => p.region).filter(Boolean))].sort();

      let gtMapped = Array(roles.length).fill(0), gtMappedT = 0;
      let gtApp = Array(roles.length).fill(0), gtAppT = 0;
      let gtCert = Array(roles.length).fill(0), gtCertT = 0;

      const dataRows = [];

      regions.forEach(reg => {
        const rRows = data.filter(p => p.region === reg);
        const mapped = roles.map(role => rRows.filter(p => p.role === role).length);
        const app = roles.map(role => rRows.filter(p => p.role === role && ['Completed', 'In Progress'].includes(p.round_status)).length);
        const cert = roles.map(role => rRows.filter(p => p.role === role && p.cert_status === 'Pass').length);

        const tMap = mapped.reduce((a, b) => a + b, 0);
        const tApp = app.reduce((a, b) => a + b, 0);
        const tCert = cert.reduce((a, b) => a + b, 0);

        mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += tMap;
        app.forEach((v, i) => gtApp[i] += v); gtAppT += tApp;
        cert.forEach((v, i) => gtCert[i] += v); gtCertT += tCert;

        const appPct = tMap > 0 ? tApp / tMap : 0;
        const certPct = tApp > 0 ? tCert / tApp : null;

        dataRows.push([reg, ...mapped, tMap, ...app, tApp, appPct, ...cert, tCert, certPct]);
      });

      const gtAppPct = gtMappedT > 0 ? gtAppT / gtMappedT : 0;
      const gtCertPct = gtAppT > 0 ? gtCertT / gtAppT : null;
      dataRows.push(['Grand Total', ...gtMapped, gtMappedT, ...gtApp, gtAppT, gtAppPct, ...gtCert, gtCertT, gtCertPct]);

      dataRows.forEach((rData, idx) => {
        const r = wsSummary.addRow(rData);
        const isGrand = idx === dataRows.length - 1;

        r.eachCell({ includeEmpty: true }, (cell, c) => {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
          if (isGrand) cell.font = { bold: true };

          const appPctIdx = 2 + (roles.length + 1) * 2;
          const certPctIdx = 2 + (roles.length + 1) * 3 + 1;

          if (c === appPctIdx) {
            if (cell.value === 0) cell.value = '#DIV/0!';
            else cell.numFmt = '0%';
          }
          if (c === certPctIdx) {
            if (cell.value === null) cell.value = '#DIV/0!';
             else cell.numFmt = '0%';
          }
        });
      });

      wsSummary.addRow([]); wsSummary.addRow([]);
    };

    buildSummaryBlock('Overall', participants);
    if (participants.filter(p => p.level === 'L1').length) buildSummaryBlock('L1', participants.filter(p => p.level === 'L1'));
    if (participants.filter(p => p.level === 'L2').length) buildSummaryBlock('L2', participants.filter(p => p.level === 'L2'));

    // ==========================================
    // SHEET 2: STATUS
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');

    const baseCols = [
      'S.NO.', 'MAIN ROUND DATE', 'Level', 'REGION', 'MSPIN', 'DEALER_CD_FOR_CD', 'DEALER_NAME',
      'CITY', 'CHANNEL', 'NAME', 'DESG', 'Trainer Name', 'Agency', 'From Time', 'To Time'
    ];
    const tailCols = ['Total', 'Overall Total', 'Percentage', 'Attendance Status', 'Certified'];

    const baseLen = baseCols.length;
    const tailStart = baseLen + totalRoundCols + 1;
    const tailEnd = tailStart + tailCols.length - 1;

    // Column widths
    const baseWidths = [8, 15, 8, 8, 15, 18, 35, 15, 12, 25, 12, 22, 10, 12, 12];
    baseWidths.forEach((w, i) => { wsStatus.getColumn(i + 1).width = w; });
    for (let i = baseLen + 1; i <= tailEnd; i++) wsStatus.getColumn(i).width = 12;

    // Header rows
    const hr1 = [...baseCols];
    roundColumnGroups.forEach(g => {
      hr1.push(g.label, ...Array(g.rounds.length - 1).fill(''));
    });
    hr1.push(...tailCols);

    const hr2 = [...Array(baseLen).fill(''), ...allRoundCols, ...Array(tailCols.length).fill('')];

    wsStatus.addRow(hr1);
    wsStatus.addRow(hr2);

    // Merge headers
    let roundColStart = baseLen + 1;
    roundColumnGroups.forEach(g => {
      if (g.rounds.length > 1) {
        wsStatus.mergeCells(1, roundColStart, 1, roundColStart + g.rounds.length - 1);
      }
      roundColStart += g.rounds.length;
    });
    for (let c = 1; c <= baseLen; c++) wsStatus.mergeCells(1, c, 2, c);
    for (let c = tailStart; c <= tailEnd; c++) wsStatus.mergeCells(1, c, 2, c);

    // Header styling
    [1, 2].forEach(rowNum => {
      const r = wsStatus.getRow(rowNum);
      r.height = 30;
      r.eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    // Data rows
    participants.forEach((p, idx) => {
      const rm = roundMap[p.mpin] || {};
      const pRounds = projectRounds[p.project_name] || [];

      const scores = allRoundCols.map(rName =>
        pRounds.includes(rName) && rm[rName] !== undefined && rm[rName] !== null ? Number(rm[rName]) : ''
      );

      const numeric = scores.filter(v => typeof v === 'number');
      const total = numeric.reduce((a, b) => a + b, 0);
      const overallTotal = 150; 
      
      // ✅ FIXED: Pick percentage directly from DB
      const percentage = p.percentage !== null ? Math.round(Number(p.percentage)) : 0;

      const appeared = ['Completed', 'In Progress'].includes(p.round_status);
      const attendance = appeared ? 'Appeared' : 'Not Appeared';
      const certified = appeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : '';

      const row = wsStatus.addRow([
        idx + 1, new Date(p.date), p.level, p.region, 
        Number(p.mpin), 
        p.dealer_code, p.dealer_name, p.city, p.channel, p.name, p.role, 
        p.trainer_name || '—', p.agency || '—', p.time_from, p.time_to,
        ...scores,
        Number(total), 
        Number(overallTotal), 
        Number(percentage), 
        attendance, certified
      ]);

      row.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (colNum === 2) cell.numFmt = 'dd-mmm-yy';
        
        // ✅ FIXED: Use 0.00"%" so it shows the DB value exactly (e.g., 93.33%)
        if (colNum === tailStart + 2)  cell.numFmt = '0"%"'; 
      });

      row.getCell(7).alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell(10).alignment = { vertical: 'middle', horizontal: 'left' };
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="TV Main Round Result Nov\'26.xlsx"');
    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportTVOverallResult]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportTVWinners = async (req, res) => {
  try {
    const { level } = req.query;
    if (!level) return res.status(400).json({ success: false, error: 'Level query parameter is required (e.g., ?level=L1)' });

    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

    // 1. Fetch Project Round Configs
    const [configs] = await pool.query(
      `SELECT project_name, rounds FROM project_round_config WHERE project_name IN (?)`,
      [projects]
    );
    const projectRounds = {};
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
    });

    // 2. Fetch Participants
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, 
              r1.total_r1 AS round1_score
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN round_1 r1 ON r1.mpin = p.mpin
       WHERE p.project_name IN (?) AND p.level = ?
       ORDER BY p.region, p.role, p.mpin`,
      [projects, level]
    );

    if (!participants.length) return res.status(404).json({ success: false, error: 'No data found' });

    // 3. Fetch Round Scores
    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );
    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score;
    });

    // 4. Process Data
    const processedData = participants.map(p => {
      const rm = roundMap[p.mpin] || {};
      const isAppeared = ['Completed', 'In Progress'].includes(p.round_status);
      const pRounds = projectRounds[p.project_name] || [];

      const total = pRounds.reduce((sum, rName) => sum + (Number(rm[rName]) || 0), 0);

      let lastRoundScore = 0;
      if (pRounds.includes('Round 3A') || pRounds.includes('Round 3B')) {
        lastRoundScore = (Number(rm['Round 3A']) || 0) + (Number(rm['Round 3B']) || 0);
      } else if (pRounds.length > 0) {
        const lastRoundName = pRounds[pRounds.length - 1];
        lastRoundScore = Number(rm[lastRoundName]) || 0;
      }

      return {
        ...p,
        isAppeared,
        total,
        lastRoundScore,
        round1_score: p.round1_score || 0,
        dob: p.dob ? new Date(p.dob) : new Date('1900-01-01'),
        rm
      };
    });

    // 5. Group by Region & Role
    const groups = {};
    processedData.forEach(p => {
      const key = `${p.region}|${p.role}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(p);
    });

    // ✅ Mark certification for EVERY participant BEFORE ranking so peer lookups work
    processedData.forEach(p => {
      p.isCertified = p.isAppeared && p.cert_status === 'Pass';
    });

    // 6. Sort and Rank (only Certified = Yes users get 1st/2nd/3rd)
    Object.keys(groups).forEach(key => {
      groups[key].sort((a, b) => {
        if (a.isAppeared !== b.isAppeared) return a.isAppeared ? -1 : 1;
        if (!a.isAppeared) return a.mpin.localeCompare(b.mpin);
        if (b.total !== a.total) return b.total - a.total;
        if (b.round1_score !== a.round1_score) return b.round1_score - a.round1_score;
        if (b.lastRoundScore !== a.lastRoundScore) return b.lastRoundScore - a.lastRoundScore;
        return a.dob - b.dob;
      });

      let rank = 1;
      let lastRow = null;

      for (let i = 0; i < groups[key].length; i++) {
        const p = groups[key][i];

        // ✅ Only Certified = Yes users are eligible for ranking (already computed above)
        if (!p.isCertified) {
          p.winner = '';
          p.remarks = '';
          continue;              // do NOT advance rank
        }

        if (lastRow && lastRow.isCertified) {
          if (p.total !== lastRow.total) rank++;
          else if (p.round1_score !== lastRow.round1_score) rank++;
          else if (p.lastRoundScore !== lastRow.lastRoundScore) rank++;
          else if (p.dob.getTime() !== lastRow.dob.getTime()) rank++;
        }

        if (rank <= 3) {
          p.winner = rank === 1 ? '1st' : rank === 2 ? '2nd' : '3rd';

          // ✅ Tie-breaks scoped by priority: only peers tied on ALL higher criteria
          const certifiedPeers = groups[key].filter(o => o.isCertified && o !== p);

          const sameTotalPeers = certifiedPeers.filter(o => o.total === p.total);

          const dobLevelPeers = sameTotalPeers.filter(o =>
            o.round1_score === p.round1_score &&
            o.lastRoundScore === p.lastRoundScore &&
            o.dob.getTime() !== p.dob.getTime()
          );

          const r1LevelPeers = sameTotalPeers.filter(o =>
            o.round1_score !== p.round1_score
          );

          const lastRoundLevelPeers = sameTotalPeers.filter(o =>
            o.round1_score === p.round1_score &&
            o.lastRoundScore !== p.lastRoundScore
          );

          if (dobLevelPeers.length > 0) {
            p.remarks = "Selected based on DOB tie-breaker as per rules when marks were equal.";
          } else if (r1LevelPeers.length > 0) {
            p.remarks = "Selected based on Round 1 Score tie-breaker when main round marks were equal.";
          } else if (lastRoundLevelPeers.length > 0) {
            p.remarks = "Selected based on Last Round Score tie-breaker when main rounds and R1 were equal.";
          } else {
            p.remarks = '';
          }
        } else {
          p.winner = '';
          p.remarks = '';
        }
        lastRow = p;
      }
    });

    const sortedData = [];
    Object.keys(groups).sort().forEach(key => {
      sortedData.push(...groups[key]);
    });

    // ==========================================
    // 5. BUILD WORKBOOK
    // ==========================================
    const wb = new ExcelJS.Workbook();

    // ---- Summary sheet ---- (UNCHANGED)
    const wsSummary = wb.addWorksheet('Summary');
    const rolesList = [...new Set(processedData.map(p => p.role).filter(Boolean))].sort();
    const nRoles = rolesList.length;
    const allRegions = [...new Set(processedData.map(p => p.region))].sort();

    const hr1 = [
      'REGION',
      'Mapped', ...Array(Math.max(nRoles - 1, 0)).fill(''), 'Total',
      'Appeared', ...Array(Math.max(nRoles - 1, 0)).fill(''), 'Total', 'Appeared %',
      'Certified', ...Array(Math.max(nRoles - 1, 0)).fill(''), 'Total', 'Certified % from Appeared'
    ];
    const hr2 = ['', ...rolesList, 'Total', ...rolesList, 'Total', '', ...rolesList, 'Total', ''];

    wsSummary.addRow(hr1);
    wsSummary.addRow(hr2);

    wsSummary.mergeCells('A1:A2');
    let cIdx = 2;
    wsSummary.mergeCells(1, cIdx, 1, cIdx + nRoles); cIdx += nRoles + 1;
    wsSummary.mergeCells(1, cIdx, 1, cIdx + nRoles); cIdx += nRoles + 1;
    wsSummary.mergeCells(1, cIdx, 2, cIdx); cIdx += 1;
    wsSummary.mergeCells(1, cIdx, 1, cIdx + nRoles); cIdx += nRoles + 1;
    wsSummary.mergeCells(1, cIdx, 2, cIdx);

    [1, 2].forEach(r => {
      wsSummary.getRow(r).eachCell({ includeEmpty: true }, cell => {
        cell.font = { bold: true, size: 10 };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    const gtMapped = Array(nRoles).fill(0), gtApp = Array(nRoles).fill(0), gtCert = Array(nRoles).fill(0);
    let gtMappedT = 0, gtAppT = 0, gtCertT = 0;

    const appPctCol = 2 + (nRoles + 1) * 2;
    const certPctCol = 2 + (nRoles + 1) * 3 + 1;

    allRegions.forEach(reg => {
      const rRows = processedData.filter(p => p.region === reg);
      const mapped = rolesList.map(role => rRows.filter(p => p.role === role).length);
      const app = rolesList.map(role => rRows.filter(p => p.role === role && p.isAppeared).length);
      const cert = rolesList.map(role => rRows.filter(p => p.role === role && p.cert_status === 'Pass').length);

      const tMap = mapped.reduce((a, b) => a + b, 0);
      const tApp = app.reduce((a, b) => a + b, 0);
      const tCert = cert.reduce((a, b) => a + b, 0);

      mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += tMap;
      app.forEach((v, i) => gtApp[i] += v); gtAppT += tApp;
      cert.forEach((v, i) => gtCert[i] += v); gtCertT += tCert;

      const row = wsSummary.addRow([
        reg, ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : 0
      ]);

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === appPctCol || c === certPctCol) cell.numFmt = '0%';
      });
    });

    const gtRow = wsSummary.addRow([
      'Grand Total', ...gtMapped, gtMappedT, ...gtApp, gtAppT, gtMappedT > 0 ? gtAppT / gtMappedT : 0, ...gtCert, gtCertT, gtAppT > 0 ? gtCertT / gtAppT : 0
    ]);
    gtRow.eachCell((cell, c) => {
      cell.font = { bold: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      if (c === appPctCol || c === certPctCol) cell.numFmt = '0%';
    });

    // ---- Individual role sheets ---- (UNCHANGED)
    const uniqueRoles = [...new Set(sortedData.map(p => p.role || 'Unknown'))].sort();

    uniqueRoles.forEach(role => {
      const roleData = sortedData.filter(p => p.role === role);
      if (roleData.length === 0) return;

      const sheetName = role.replace(/[\\\/\?\*\[\]]/g, '').substring(0, 31) || 'Role';
      const wsRole = wb.addWorksheet(sheetName);

      const roleRounds = [...new Set(roleData.flatMap(p => projectRounds[p.project_name] || []))];
      roleRounds.sort((a, b) => {
        const numA = parseInt(a.match(/\d+/)?.[0] || 0);
        const numB = parseInt(b.match(/\d+/)?.[0] || 0);
        if (numA !== numB) return numA - numB;
        return a.localeCompare(b);
      });

      const dynamicColumns = [
        { header: 'S.NO.', key: 'sno', width: 8 },
        { header: 'MAIN ROUND DATE', key: 'date', width: 15 },
        { header: 'Level', key: 'level', width: 8 },
        { header: 'REGION', key: 'region', width: 10 },
        { header: 'MSPIN', key: 'mpin', width: 15 },
        { header: 'DEALER_CD_FOR_CD', key: 'dealer_code', width: 18 },
        { header: 'DEALER_NAME', key: 'dealer_name', width: 40 },
        { header: 'CITY', key: 'city', width: 15 },
        { header: 'Channel', key: 'channel', width: 12 },
        { header: 'NAME', key: 'name', width: 25 },
        { header: 'DESG', key: 'role', width: 12 },
      ];

      roleRounds.forEach(rName => {
        dynamicColumns.push({
          header: rName,
          key: rName.replace(/\s+/g, '_').toLowerCase(),
          width: 10
        });
      });

      dynamicColumns.push(
        { header: 'Total', key: 'total', width: 12 },
        { header: 'Overall Total', key: 'overall', width: 12 },
        { header: 'Certified', key: 'certified', width: 12 },
        { header: 'DOB', key: 'dob', width: 15 },
        { header: 'Last Round Score', key: 'last_round', width: 15 },
        { header: 'Round 1', key: 'r1', width: 10 },
        { header: 'Percentage', key: 'percentage', width: 12 },
        { header: 'Winners', key: 'winner', width: 10 },
        { header: 'Remarks', key: 'remarks', width: 50 }
      );

      wsRole.columns = dynamicColumns;

      const hRow = wsRole.getRow(1);
      hRow.height = 30;
      hRow.eachCell((cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });

      roleData.forEach((p, idx) => {
        const total = p.total;
        const overall = 150;
        const pct = total / overall;

        const rowData = {
          sno: idx + 1,
          date: new Date(p.date),
          level: p.level,
          region: p.region,
          mpin: Number(p.mpin),
          dealer_code: p.dealer_code,
          dealer_name: p.dealer_name,
          city: p.city,
          channel: p.channel,
          name: p.name,
          role: p.role,
          total: Number(total),
          overall: overall,
          certified: p.isAppeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : 'Not Appeared',
          dob: p.dob.getTime() === new Date('1900-01-01').getTime() ? '—' : p.dob,
          last_round: p.lastRoundScore,
          r1: Number(p.round1_score),
          percentage: pct,
          winner: p.winner || '',
          remarks: p.remarks || ''
        };

        roleRounds.forEach(rName => {
          const key = rName.replace(/\s+/g, '_').toLowerCase();
          rowData[key] = p.rm[rName] !== undefined && p.rm[rName] !== null ? Number(p.rm[rName]) : '';
        });

        const row = wsRole.addRow(rowData);

        row.eachCell({ includeEmpty: true }, (cell) => {
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });

        if (row.getCell('date').value) row.getCell('date').numFmt = 'dd-mmm-yy';
        if (row.getCell('dob').value !== '—') row.getCell('dob').numFmt = 'dd-mmm-yy';

        row.getCell('percentage').numFmt = '0%';

        row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
        row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
        row.getCell('remarks').alignment = { vertical: 'middle', horizontal: 'left' };
      });
    });

    const filename = `TV Main Round Result Sep'26 -${level}_With Score.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportTVWinners]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// exports.exportTVWinnersZIP = async (req, res) => {
//   try {
//     const { level } = req.query;
//     if (!level) return res.status(400).json({ success: false, error: 'Level query parameter is required (e.g., ?level=L1)' });

//     const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

//     // 1. Fetch Project Round Configs
//     const [configs] = await pool.query(
//       `SELECT project_name, rounds FROM project_round_config WHERE project_name IN (?)`,
//       [projects]
//     );
//     const projectRounds = {};
//     configs.forEach(c => {
//       const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
//       projectRounds[c.project_name] = parsed.map(r => r.name);
//     });

//     // 2. Fetch Participants
//     const [participants] = await pool.query(
//       `SELECT p.*, 
//               d.round_status, d.status AS cert_status, 
//               r1.total_r1 AS round1_score
//        FROM participants p
//        LEFT JOIN dashboard d ON d.mpin = p.mpin
//        LEFT JOIN round_1 r1 ON r1.mpin = p.mpin
//        WHERE p.project_name IN (?) AND p.level = ?
//        ORDER BY p.region, p.role, p.mpin`,
//       [projects, level]
//     );

//     if (!participants.length) return res.status(404).json({ success: false, error: 'No data found' });

//     // 3. Fetch Round Scores
//     const mpins = participants.map(p => p.mpin);
//     const [rounds] = await pool.query(
//       `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
//       [mpins]
//     );
//     const roundMap = {};
//     rounds.forEach(r => {
//       (roundMap[r.mpin] ||= {})[r.round_name] = r.score;
//     });

//     // 4. Process Data & Ranking
//     const processedData = participants.map(p => {
//       const rm = roundMap[p.mpin] || {};
//       const isAppeared = ['Completed', 'In Progress'].includes(p.round_status);
      
//       const pRounds = projectRounds[p.project_name] || [];
//       const total = pRounds.reduce((sum, rName) => sum + (Number(rm[rName]) || 0), 0);
      
//       let lastRoundScore = 0;
//       if (pRounds.includes('Round 3A') || pRounds.includes('Round 3B')) {
//         lastRoundScore = (Number(rm['Round 3A']) || 0) + (Number(rm['Round 3B']) || 0);
//       } else if (pRounds.length > 0) {
//         const lastRoundName = pRounds[pRounds.length - 1];
//         lastRoundScore = Number(rm[lastRoundName]) || 0;
//       }
      
//       return {
//         ...p,
//         isAppeared,
//         total,
//         lastRoundScore,
//         round1_score: p.round1_score || 0,
//         dob: p.dob ? new Date(p.dob) : new Date('1900-01-01'), 
//       };
//     });

//     // Group by Region & Role
//     const groups = {};
//     processedData.forEach(p => {
//       const key = `${p.region}|${p.role}`;
//       if (!groups[key]) groups[key] = [];
//       groups[key].push(p);
//     });

//     // Sort and Rank
//     Object.keys(groups).forEach(key => {
//       groups[key].sort((a, b) => {
//         if (a.isAppeared !== b.isAppeared) return a.isAppeared ? -1 : 1;
//         if (!a.isAppeared) return a.mpin.localeCompare(b.mpin); 

//         if (b.total !== a.total) return b.total - a.total; 
//         if (b.round1_score !== a.round1_score) return b.round1_score - a.round1_score; 
//         if (b.lastRoundScore !== a.lastRoundScore) return b.lastRoundScore - a.lastRoundScore; 
//         return a.dob - b.dob; 
//       });

//       let rank = 1;
//       let lastRow = null;

//       for (let i = 0; i < groups[key].length; i++) {
//         const p = groups[key][i];
        
//         if (!p.isAppeared) {
//           p.winner = '';
//           p.remarks = '';
//           continue;
//         }

//         if (lastRow && lastRow.isAppeared) {
//           if (p.total !== lastRow.total) rank++;
//           else if (p.round1_score !== lastRow.round1_score) rank++;
//           else if (p.lastRoundScore !== lastRow.lastRoundScore) rank++;
//           else if (p.dob.getTime() !== lastRow.dob.getTime()) rank++;
//         }
        
//         if (rank <= 3) {
//           p.winner = rank === 1 ? '1st' : rank === 2 ? '2nd' : '3rd';
          
//           const hasDobTie = groups[key].some(other => 
//             other.isAppeared && other.total === p.total && other.round1_score === p.round1_score && 
//             other.lastRoundScore === p.lastRoundScore && other.dob.getTime() !== p.dob.getTime()
//           );

//           if (hasDobTie) {
//             p.remarks = "Selected based on DOB tie-breaker as per rules when marks were equal.";
//           } else {
//             const hasR1Tie = groups[key].some(other => 
//               other.isAppeared && other.total === p.total && other.round1_score !== p.round1_score
//             );
//             if (hasR1Tie) {
//                p.remarks = "Selected based on Round 1 Score tie-breaker when main round marks were equal.";
//             } else {
//                const hasLastRoundTie = groups[key].some(other => 
//                   other.isAppeared && other.total === p.total && other.round1_score === p.round1_score && other.lastRoundScore !== p.lastRoundScore
//                );
//                if (hasLastRoundTie) {
//                  p.remarks = "Selected based on Last Round Score tie-breaker when main rounds and R1 were equal.";
//                } else {
//                  p.remarks = '';
//                }
//             }
//           }
//         } else {
//           p.winner = '';
//           p.remarks = '';
//         }
//         lastRow = p;
//       }
//     });

//     // Flatten back to array
//     const sortedData = [];
//     Object.keys(groups).sort().forEach(key => {
//       sortedData.push(...groups[key]);
//     });

//     // ==========================================
//     // 5. BUILD EXCEL FILES
//     // ==========================================
//     const zip = new AdmZip();
    
//     const uniqueRoles = [...new Set(processedData.map(p => p.role).filter(Boolean))].sort();
//     const uniqueRegions = [...new Set(processedData.map(p => p.region).filter(Boolean))].sort();
//     const numRoles = uniqueRoles.length;

//     // ==========================================
//     // FILE 1: GLOBAL SUMMARY
//     // ==========================================
//     const wbSummary = new ExcelJS.Workbook();
//     const wsSummary = wbSummary.addWorksheet('Summary');
    
//     const writeSummaryHeaders = (ws) => {
//       const hr1 = [
//         'REGION', 'CONTEST LOCATION', 
//         'Mapped', ...Array(numRoles - 1).fill(''), 'Total', 
//         'Appeared', ...Array(numRoles - 1).fill(''), 'Total', 'Appeared %', 
//         'Certified', ...Array(numRoles - 1).fill(''), 'Total', 'Certified % from Appeared'
//       ];
//       const hr2 = ['', '', ...uniqueRoles, 'Total', ...uniqueRoles, 'Total', '', ...uniqueRoles, 'Total', ''];
      
//       ws.addRow(hr1);
//       ws.addRow(hr2);

//       ws.mergeCells('A1:A2'); ws.mergeCells('B1:B2');
//       let cIdx = 3;
//       ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
//       ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
//       ws.mergeCells(1, cIdx, 2, cIdx); cIdx += 1; 
//       ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
//       ws.mergeCells(1, cIdx, 2, cIdx); 

//       [1, 2].forEach(r => {
//         ws.getRow(r).eachCell({ includeEmpty: true }, cell => {
//           cell.font = { bold: true, size: 10 };
//           cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
//           cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
//           cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//         });
//       });
//     };

//     const writeSummaryRow = (ws, region, rows) => {
//       const mapped = uniqueRoles.map(role => rows.filter(p => p.role === role).length);
//       const app = uniqueRoles.map(role => rows.filter(p => p.role === role && p.isAppeared).length);
//       const cert = uniqueRoles.map(role => rows.filter(p => p.role === role && p.cert_status === 'Pass').length);

//       const tMap = mapped.reduce((a, b) => a + b, 0);
//       const tApp = app.reduce((a, b) => a + b, 0);
//       const tCert = cert.reduce((a, b) => a + b, 0);

//       const row = ws.addRow([
//         region, 'Online', ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : 0
//       ]);

//       row.eachCell({ includeEmpty: true }, (cell, c) => {
//         cell.alignment = { vertical: 'middle', horizontal: 'center' };
//         cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//         if (c === 3 + (numRoles + 1) * 2 || c === 3 + (numRoles + 1) * 3 + 1) cell.numFmt = '0%';
//       });
//     };

//     writeSummaryHeaders(wsSummary);

//     const gtMapped = Array(numRoles).fill(0), gtApp = Array(numRoles).fill(0), gtCert = Array(numRoles).fill(0);
//     let gtMappedT = 0, gtAppT = 0, gtCertT = 0;

//     uniqueRegions.forEach(reg => {
//       const rRows = processedData.filter(p => p.region === reg);
//       writeSummaryRow(wsSummary, reg, rRows);

//       const mapped = uniqueRoles.map(role => rRows.filter(p => p.role === role).length);
//       const app = uniqueRoles.map(role => rRows.filter(p => p.role === role && p.isAppeared).length);
//       const cert = uniqueRoles.map(role => rRows.filter(p => p.role === role && p.cert_status === 'Pass').length);

//       mapped.forEach((v, i) => gtMapped[i] += v); gtMappedT += mapped.reduce((a, b) => a + b, 0);
//       app.forEach((v, i) => gtApp[i] += v); gtAppT += app.reduce((a, b) => a + b, 0);
//       cert.forEach((v, i) => gtCert[i] += v); gtCertT += cert.reduce((a, b) => a + b, 0);
//     });

//     const gtRow = wsSummary.addRow([
//       'Grand Total', '', ...gtMapped, gtMappedT, ...gtApp, gtAppT, gtMappedT > 0 ? gtAppT / gtMappedT : 0, ...gtCert, gtCertT, gtAppT > 0 ? gtCertT / gtAppT : 0
//     ]);
//     gtRow.eachCell((cell, c) => {
//       cell.font = { bold: true };
//       cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//       cell.alignment = { vertical: 'middle', horizontal: 'center' };
//       if (c === 3 + (numRoles + 1) * 2 || c === 3 + (numRoles + 1) * 3 + 1) cell.numFmt = '0%';
//     });

//     const summaryBuffer = await wbSummary.xlsx.writeBuffer();
//     zip.addFile(`Summary_${level}.xlsx`, Buffer.from(summaryBuffer));

//     // ==========================================
//     // FILE 2+: INDIVIDUAL REGIONS (Multi-Sheet)
//     // ==========================================
//     for (const region of uniqueRegions) {
//       const regionData = sortedData.filter(p => p.region === region);

//       const wbRegion = new ExcelJS.Workbook();

//       // --- SHEET 1: REGION SUMMARY ---
//       const wsRegionSummary = wbRegion.addWorksheet('Summary');
//       writeSummaryHeaders(wsRegionSummary);
//       writeSummaryRow(wsRegionSummary, region, regionData);
      
//       const mapped = uniqueRoles.map(role => regionData.filter(p => p.role === role).length);
//       const app = uniqueRoles.map(role => regionData.filter(p => p.role === role && p.isAppeared).length);
//       const cert = uniqueRoles.map(role => regionData.filter(p => p.role === role && p.cert_status === 'Pass').length);
      
//       const tMap = mapped.reduce((a, b) => a + b, 0);
//       const tApp = app.reduce((a, b) => a + b, 0);
//       const tCert = cert.reduce((a, b) => a + b, 0);
      
//       const regGtRow = wsRegionSummary.addRow([
//         'Region Total', '', ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : 0
//       ]);
//       regGtRow.eachCell((cell, c) => {
//         cell.font = { bold: true };
//         cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//         cell.alignment = { vertical: 'middle', horizontal: 'center' };
//         if (c === 3 + (numRoles + 1) * 2 || c === 3 + (numRoles + 1) * 3 + 1) cell.numFmt = '0%';
//       });

//       // --- SHEETS 2+: INDIVIDUAL ROLES ---
//       const regionRoles = [...new Set(regionData.map(p => p.role).filter(Boolean))].sort();
      
//       regionRoles.forEach(role => {
//         const roleData = regionData.filter(p => p.role === role);
//         if (roleData.length === 0) return;

//         const wsRole = wbRegion.addWorksheet(role);

//         wsRole.columns = [
//           { header: 'S.NO.', key: 'sno', width: 8 },
//           { header: 'MAIN ROUND DATE', key: 'date', width: 15 },
//           { header: 'Level', key: 'level', width: 8 },
//           { header: 'REGION', key: 'region', width: 10 },
//           { header: 'MSPIN', key: 'mpin', width: 15 },
//           { header: 'DEALER_CD_FOR_CD', key: 'dealer_code', width: 18 },
//           { header: 'DEALER_NAME', key: 'dealer_name', width: 40 },
//           { header: 'CITY', key: 'city', width: 15 },
//           { header: 'Channel', key: 'channel', width: 12 },
//           { header: 'NAME', key: 'name', width: 25 },
//           { header: 'DESG', key: 'role', width: 12 },
//           { header: 'Certified', key: 'certified', width: 12 },
//           { header: 'Winners', key: 'winner', width: 10 },
//           { header: 'Remarks', key: 'remarks', width: 50 }
//         ];

//         const hRow = wsRole.getRow(1);
//         hRow.height = 30;
//         hRow.eachCell((cell) => {
//           cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
//           cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
//           cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
//           cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//         });

//         roleData.forEach((p, idx) => {
//           const row = wsRole.addRow({
//             sno: idx + 1,
//             date: new Date(p.date),
//             level: p.level,
//             region: p.region,
//             mpin: p.mpin,
//             dealer_code: p.dealer_code,
//             dealer_name: p.dealer_name,
//             city: p.city,
//             channel: p.channel,
//             name: p.name,
//             role: p.role,
//             // ✅ UPDATED: Already had this logic, just ensuring consistency
//             certified: p.isAppeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : 'Not Appeared',
//             winner: p.winner || '',
//             remarks: p.remarks || ''
//           });

//           row.eachCell({ includeEmpty: true }, (cell) => {
//             cell.alignment = { vertical: 'middle', horizontal: 'center' };
//             cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
//           });

//           if (row.getCell('date').value) row.getCell('date').numFmt = 'dd-mmm-yy';
          
//           row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
//           row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
//           row.getCell('remarks').alignment = { vertical: 'middle', horizontal: 'left' };
//         });
//       });

//       const regionBuffer = await wbRegion.xlsx.writeBuffer();
//       zip.addFile(`Region_${region}_${level}.xlsx`, Buffer.from(regionBuffer));
//     }

//     // ==========================================
//     // 6. SEND ZIP RESPONSE
//     // ==========================================
//     const zipBuffer = zip.toBuffer();
//     res.setHeader('Content-Type', 'application/zip');
//     res.setHeader('Content-Disposition', `attachment; filename="TV_Winners_${level}.zip"`);
//     res.send(zipBuffer);

//   } catch (err) {
//     console.error('[exportTVWinnersZIP]', err);
//     res.status(500).json({ success: false, error: err.message });
//   }
// };

exports.exportTVWinnersZIP = async (req, res) => {
  try {
    const { level } = req.query;
    if (!level) return res.status(400).json({ success: false, error: 'Level query parameter is required (e.g., ?level=L1)' });

    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];

    // 1. Fetch Project Round Configs
    const [configs] = await pool.query(
      `SELECT project_name, rounds FROM project_round_config WHERE project_name IN (?)`,
      [projects]
    );
    const projectRounds = {};
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
    });

    // 2. Fetch Participants
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, 
              r1.total_r1 AS round1_score
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN round_1 r1 ON r1.mpin = p.mpin
       WHERE p.project_name IN (?) AND p.level = ?
       ORDER BY p.region, p.role, p.mpin`,
      [projects, level]
    );

    if (!participants.length) return res.status(404).json({ success: false, error: 'No data found' });

    // 3. Fetch Round Scores
    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );
    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score;
    });

    // 4. Process Data & Ranking
    const processedData = participants.map(p => {
      const rm = roundMap[p.mpin] || {};
      const isAppeared = ['Completed', 'In Progress'].includes(p.round_status);
      
      const pRounds = projectRounds[p.project_name] || [];
      const total = pRounds.reduce((sum, rName) => sum + (Number(rm[rName]) || 0), 0);
      
      let lastRoundScore = 0;
      if (pRounds.includes('Round 3A') || pRounds.includes('Round 3B')) {
        lastRoundScore = (Number(rm['Round 3A']) || 0) + (Number(rm['Round 3B']) || 0);
      } else if (pRounds.length > 0) {
        const lastRoundName = pRounds[pRounds.length - 1];
        lastRoundScore = Number(rm[lastRoundName]) || 0;
      }
      
      return {
        ...p,
        isAppeared,
        total,
        lastRoundScore,
        round1_score: p.round1_score || 0,
        dob: p.dob ? new Date(p.dob) : new Date('1900-01-01'), 
      };
    });

    // Group by Region & Role
    const groups = {};
    processedData.forEach(p => {
      const key = `${p.region}|${p.role}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(p);
    });

    // ✅ Mark certification for EVERY participant BEFORE ranking so peer lookups work
    processedData.forEach(p => {
      p.isCertified = p.isAppeared && p.cert_status === 'Pass';
    });

    // Sort and Rank (only Certified = Yes users get 1st/2nd/3rd)
    Object.keys(groups).forEach(key => {
      groups[key].sort((a, b) => {
        if (a.isAppeared !== b.isAppeared) return a.isAppeared ? -1 : 1;
        if (!a.isAppeared) return a.mpin.localeCompare(b.mpin); 

        if (b.total !== a.total) return b.total - a.total; 
        if (b.round1_score !== a.round1_score) return b.round1_score - a.round1_score; 
        if (b.lastRoundScore !== a.lastRoundScore) return b.lastRoundScore - a.lastRoundScore; 
        return a.dob - b.dob; 
      });

      let rank = 1;
      let lastRow = null;

      for (let i = 0; i < groups[key].length; i++) {
        const p = groups[key][i];

        // ✅ Only Certified = Yes users are eligible for ranking (already computed above)
        if (!p.isCertified) {
          p.winner = '';
          p.remarks = '';
          continue;              // do NOT advance rank
        }

        if (lastRow && lastRow.isCertified) {
          if (p.total !== lastRow.total) rank++;
          else if (p.round1_score !== lastRow.round1_score) rank++;
          else if (p.lastRoundScore !== lastRow.lastRoundScore) rank++;
          else if (p.dob.getTime() !== lastRow.dob.getTime()) rank++;
        }
        
        if (rank <= 3) {
          p.winner = rank === 1 ? '1st' : rank === 2 ? '2nd' : '3rd';

          // ✅ Tie-breaks scoped by priority: only peers tied on ALL higher criteria
          const certifiedPeers = groups[key].filter(o => o.isCertified && o !== p);

          const sameTotalPeers = certifiedPeers.filter(o => o.total === p.total);

          const dobLevelPeers = sameTotalPeers.filter(o =>
            o.round1_score === p.round1_score &&
            o.lastRoundScore === p.lastRoundScore &&
            o.dob.getTime() !== p.dob.getTime()
          );

          const r1LevelPeers = sameTotalPeers.filter(o =>
            o.round1_score !== p.round1_score
          );

          const lastRoundLevelPeers = sameTotalPeers.filter(o =>
            o.round1_score === p.round1_score &&
            o.lastRoundScore !== p.lastRoundScore
          );

          if (dobLevelPeers.length > 0) {
            p.remarks = "Selected based on DOB tie-breaker as per rules when marks were equal.";
          } else if (r1LevelPeers.length > 0) {
            p.remarks = "Selected based on Round 1 Score tie-breaker when main round marks were equal.";
          } else if (lastRoundLevelPeers.length > 0) {
            p.remarks = "Selected based on Last Round Score tie-breaker when main rounds and R1 were equal.";
          } else {
            p.remarks = '';
          }
        } else {
          p.winner = '';
          p.remarks = '';
        }
        lastRow = p;
      }
    });

    // Flatten back to array
    const sortedData = [];
    Object.keys(groups).sort().forEach(key => {
      sortedData.push(...groups[key]);
    });

    // ==========================================
    // 5. BUILD EXCEL FILES
    // ==========================================
    const zip = new AdmZip();
    
    const uniqueRoles = [...new Set(processedData.map(p => p.role).filter(Boolean))].sort();
    const uniqueRegions = [...new Set(processedData.map(p => p.region).filter(Boolean))].sort();
    const numRoles = uniqueRoles.length;

    // ✅ Helper functions kept at the top so Region Files can use them
    const writeSummaryHeaders = (ws) => {
      const hr1 = [
        'REGION', 'CONTEST LOCATION', 
        'Mapped', ...Array(numRoles - 1).fill(''), 'Total', 
        'Appeared', ...Array(numRoles - 1).fill(''), 'Total', 'Appeared %', 
        'Certified', ...Array(numRoles - 1).fill(''), 'Total', 'Certified % from Appeared'
      ];
      const hr2 = ['', '', ...uniqueRoles, 'Total', ...uniqueRoles, 'Total', '', ...uniqueRoles, 'Total', ''];
      
      ws.addRow(hr1);
      ws.addRow(hr2);

      ws.mergeCells('A1:A2'); ws.mergeCells('B1:B2');
      let cIdx = 3;
      ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
      ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
      ws.mergeCells(1, cIdx, 2, cIdx); cIdx += 1; 
      ws.mergeCells(1, cIdx, 1, cIdx + numRoles); cIdx += numRoles + 1; 
      ws.mergeCells(1, cIdx, 2, cIdx); 

      [1, 2].forEach(r => {
        ws.getRow(r).eachCell({ includeEmpty: true }, cell => {
          cell.font = { bold: true, size: 10 };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });
      });
    };

    const writeSummaryRow = (ws, region, rows) => {
      const mapped = uniqueRoles.map(role => rows.filter(p => p.role === role).length);
      const app = uniqueRoles.map(role => rows.filter(p => p.role === role && p.isAppeared).length);
      const cert = uniqueRoles.map(role => rows.filter(p => p.role === role && p.cert_status === 'Pass').length);

      const tMap = mapped.reduce((a, b) => a + b, 0);
      const tApp = app.reduce((a, b) => a + b, 0);
      const tCert = cert.reduce((a, b) => a + b, 0);

      const row = ws.addRow([
        region, 'Online', ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : 0
      ]);

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 3 + (numRoles + 1) * 2 || c === 3 + (numRoles + 1) * 3 + 1) cell.numFmt = '0%';
      });
    };

    // ==========================================
    // FILE 1+: INDIVIDUAL REGIONS (Multi-Sheet)
    // ==========================================
    for (const region of uniqueRegions) {
      const regionData = sortedData.filter(p => p.region === region);

      const wbRegion = new ExcelJS.Workbook();

      // --- SHEET 1: REGION SUMMARY ---
      const wsRegionSummary = wbRegion.addWorksheet('Summary');
      writeSummaryHeaders(wsRegionSummary);
      writeSummaryRow(wsRegionSummary, region, regionData); 
      
      // Add Grand Total for the region (acts as total for the sheet)
      const mapped = uniqueRoles.map(role => regionData.filter(p => p.role === role).length);
      const app = uniqueRoles.map(role => regionData.filter(p => p.role === role && p.isAppeared).length);
      const cert = uniqueRoles.map(role => regionData.filter(p => p.role === role && p.cert_status === 'Pass').length);
      
      const tMap = mapped.reduce((a, b) => a + b, 0);
      const tApp = app.reduce((a, b) => a + b, 0);
      const tCert = cert.reduce((a, b) => a + b, 0);
      
      const regGtRow = wsRegionSummary.addRow([
        'Region Total', '', ...mapped, tMap, ...app, tApp, tMap > 0 ? tApp / tMap : 0, ...cert, tCert, tApp > 0 ? tCert / tApp : 0
      ]);
      regGtRow.eachCell((cell, c) => {
        cell.font = { bold: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        if (c === 3 + (numRoles + 1) * 2 || c === 3 + (numRoles + 1) * 3 + 1) cell.numFmt = '0%';
      });

      // --- SHEETS 2+: INDIVIDUAL ROLES ---
      const regionRoles = [...new Set(regionData.map(p => p.role).filter(Boolean))].sort();
      
      regionRoles.forEach(role => {
        const roleData = regionData.filter(p => p.role === role);
        if (roleData.length === 0) return;

        const wsRole = wbRegion.addWorksheet(role);

        wsRole.columns = [
          { header: 'S.NO.', key: 'sno', width: 8 },
          { header: 'MAIN ROUND DATE', key: 'date', width: 15 },
          { header: 'Level', key: 'level', width: 8 },
          { header: 'REGION', key: 'region', width: 10 },
          { header: 'MSPIN', key: 'mpin', width: 15 },
          { header: 'DEALER_CD_FOR_CD', key: 'dealer_code', width: 18 },
          { header: 'DEALER_NAME', key: 'dealer_name', width: 40 },
          { header: 'CITY', key: 'city', width: 15 },
          { header: 'Channel', key: 'channel', width: 12 },
          { header: 'NAME', key: 'name', width: 25 },
          { header: 'DESG', key: 'role', width: 12 },
          { header: 'Certified', key: 'certified', width: 12 },
          { header: 'Winners', key: 'winner', width: 10 },
          { header: 'Remarks', key: 'remarks', width: 50 }
        ];

        const hRow = wsRole.getRow(1);
        hRow.height = 30;
        hRow.eachCell((cell) => {
          cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });

        roleData.forEach((p, idx) => {
          const row = wsRole.addRow({
            sno: idx + 1,
            date: new Date(p.date),
            level: p.level,
            region: p.region,
            mpin: Number(p.mpin),
            dealer_code: p.dealer_code,
            dealer_name: p.dealer_name,
            city: p.city,
            channel: p.channel,
            name: p.name,
            role: p.role,
            certified: p.isAppeared ? (p.cert_status === 'Pass' ? 'Yes' : 'No') : 'Not Appeared',
            winner: p.winner || '',
            remarks: p.remarks || ''
          });

          row.eachCell({ includeEmpty: true }, (cell) => {
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
            cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
          });

          if (row.getCell('date').value) row.getCell('date').numFmt = 'dd-mmm-yy';
          
          row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
          row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
          row.getCell('remarks').alignment = { vertical: 'middle', horizontal: 'left' };
        });
      });

      const regionBuffer = await wbRegion.xlsx.writeBuffer();
      zip.addFile(`Region_${region}_${level}.xlsx`, Buffer.from(regionBuffer));
    }

    // ==========================================
    // 6. SEND ZIP RESPONSE
    // ==========================================
    const zipBuffer = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Region wise Result with Winners_${level}.zip"`);
    res.send(zipBuffer);

  } catch (err) {
    console.error('[exportTVWinnersZIP]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getTVFilters = async (req, res) => {
  try {
    const projects = ['TV_DSE&EV_L1', 'TV_TL_L1', 'TV_L2'];
    
    const [dates] = await pool.query(
      `SELECT DISTINCT date FROM participants WHERE project_name IN (?) ORDER BY date DESC`,
      [projects]
    );
    
    const [levels] = await pool.query(
      `SELECT DISTINCT level FROM participants WHERE project_name IN (?) ORDER BY level`,
      [projects]
    );
    
    res.json({
      success: true,
      dates: dates.map(d => d.date),
      levels: levels.map(l => l.level).filter(Boolean)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};


// ==========================================
// NEXA APIs
// ==========================================

exports.getNexaFilters = async (req, res) => {
  try {
    const nexaProjects = ['Nexa_L1_RM&EVRM', 'Nexa_L1_SRM', 'Nexa_L2_RM_SRM_EVRM'];

    // Fetch distinct dates across all Nexa projects
    const [dates] = await pool.query(
      `SELECT DISTINCT date
       FROM participants
       WHERE project_name IN (?) 
         AND date IS NOT NULL
       ORDER BY date DESC`,
      [nexaProjects]
    );

    return res.json({
      success: true,
      dates: dates.map(d => d.date)
    });

  } catch (err) {
    console.error('[getNexaFilters]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportNexaDailyReport = async (req, res) => {
  try {
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({ success: false, error: 'date is required (YYYY-MM-DD)' });
    }

    const nexaProjects = ['Nexa_L1_RM&EVRM', 'Nexa_L1_SRM', 'Nexa_L2_RM_SRM_EVRM'];
    const now = new Date();

    // Helper: Date-only for Excel
    const toExcelDateOnly = (dateStr) => {
      const [y, m, d] = String(dateStr).split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d));
    };

    // 1. FETCH PARTICIPANTS
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, d.marks AS total_score, d.percentage,
              t.name AS trainer_name, t.agency
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.date = ? AND p.project_name IN (?)
       ORDER BY p.region, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [date, nexaProjects]
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found for the selected date' });
    }

    // 2. FETCH ROUND SCORES
    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );

    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score !== null ? Number(r.score) : null;
    });

    // 3. FETCH ROUND CONFIG
    const [configs] = await pool.query(
      `SELECT project_name, rounds, total_score FROM project_round_config WHERE project_name IN (?)`,
      [nexaProjects]
    );

    const projectRounds = {};
    const projectMaxMarks = {};
    
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
      projectMaxMarks[c.project_name] = Number(c.total_score) || 0;
    });

    const wb = new ExcelJS.Workbook();

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');

    const h1 = [
      'Date', 'Region',
      'L1', '', '', '', '',
      'L2', '', '', '', '',
      'Overall(l1&l2)', '', '', '', ''
    ];
    const h2 = [
      '', '',
      'Eligible', 'Completed', 'Pending', 'Pass', 'Pass% on Completed',
      'Eligible', 'Completed', 'Pending', 'Pass', 'Pass% on Completed',
      'Total', 'Total Completed', 'Total Pending', 'Total Pass', 'Pass % On Completion'
    ];

    wsSummary.addRow(h1);
    wsSummary.addRow(h2);

    wsSummary.mergeCells('A1:A2');
    wsSummary.mergeCells('B1:B2');
    wsSummary.mergeCells('C1:G1');
    wsSummary.mergeCells('H1:L1');
    wsSummary.mergeCells('M1:Q1');

    [1, 2].forEach(rowNum => {
      wsSummary.getRow(rowNum).eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    const getStats = (rows) => {
      const eligible = rows.length;
      const completed = rows.filter(r => r.round_status === 'Completed').length;
      const pending = rows.filter(r => r.round_status !== 'Completed').length;
      const pass = rows.filter(r => r.cert_status === 'Pass').length;
      const passPct = completed > 0 ? pass / completed : 0;
      return { eligible, completed, pending, pass, passPct };
    };

    const regions = [...new Set(participants.map(p => p.region).filter(Boolean))].sort();
    let gtL1 = { eligible: 0, completed: 0, pending: 0, pass: 0 };
    let gtL2 = { eligible: 0, completed: 0, pending: 0, pass: 0 };

    regions.forEach(reg => {
      const regRows = participants.filter(p => p.region === reg);
      const l1Rows = regRows.filter(p => p.level === 'L1');
      const l2Rows = regRows.filter(p => p.level === 'L2');

      const l1 = getStats(l1Rows);
      const l2 = getStats(l2Rows);
      const overall = getStats(regRows);

      ['eligible', 'completed', 'pending', 'pass'].forEach(k => {
        gtL1[k] += l1[k];
        gtL2[k] += l2[k];
      });

      const row = wsSummary.addRow([
        toExcelDateOnly(date), reg,
        l1.eligible, l1.completed, l1.pending, l1.pass, l1.passPct,
        l2.eligible, l2.completed, l2.pending, l2.pass, l2.passPct,
        overall.eligible, overall.completed, overall.pending, overall.pass, overall.passPct
      ]);

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 1) cell.numFmt = 'dd-mmm-yy';
        if ([7, 12, 17].includes(c)) cell.numFmt = '0%';
      });
    });

    const gtOverall = {
      eligible: gtL1.eligible + gtL2.eligible,
      completed: gtL1.completed + gtL2.completed,
      pending: gtL1.pending + gtL2.pending,
      pass: gtL1.pass + gtL2.pass
    };
    const gtL1Pct = gtL1.completed > 0 ? gtL1.pass / gtL1.completed : 0;
    const gtL2Pct = gtL2.completed > 0 ? gtL2.pass / gtL2.completed : 0;
    const gtOverallPct = gtOverall.completed > 0 ? gtOverall.pass / gtOverall.completed : 0;

    const gtRow = wsSummary.addRow([
      'Grand Total', '',
      gtL1.eligible, gtL1.completed, gtL1.pending, gtL1.pass, gtL1Pct,
      gtL2.eligible, gtL2.completed, gtL2.pending, gtL2.pass, gtL2Pct,
      gtOverall.eligible, gtOverall.completed, gtOverall.pending, gtOverall.pass, gtOverallPct
    ]);

    gtRow.eachCell({ includeEmpty: true }, (cell, c) => {
      cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      if ([7, 12, 17].includes(c)) cell.numFmt = '0%';
    });

    wsSummary.getColumn(1).width = 14;
    wsSummary.getColumn(2).width = 10;
    for (let i = 3; i <= 17; i++) wsSummary.getColumn(i).width = 12;

    // ==========================================
    // SHEET 2: TRAINER SUMMARY
    // ==========================================
    const wsTrainer = wb.addWorksheet('Trainer Summary');

    const tHeaders = [
      { header: 'SN', key: 'sn', width: 8 },
      { header: 'Agency', key: 'agency', width: 15 },
      { header: 'Trainer', key: 'trainer', width: 25 },
      { header: 'Total Eligible', key: 'tot_elig', width: 15 },
      { header: 'L1\nEligible', key: 'l1_elig', width: 12 },
      { header: 'L1\nCompleted', key: 'l1_comp', width: 12 },
      { header: 'L1\nPass', key: 'l1_pass', width: 10 },
      { header: 'L1 Pass % on Completed', key: 'l1_pct', width: 18 },
      { header: 'L2\nEligible', key: 'l2_elig', width: 12 },
      { header: 'L2\nCompleted', key: 'l2_comp', width: 12 },
      { header: 'L2\nPass', key: 'l2_pass', width: 10 },
      { header: 'L2 Pass % on Completed', key: 'l2_pct', width: 18 }
    ];

    wsTrainer.columns = tHeaders;

    const thRow = wsTrainer.getRow(1);
    thRow.height = 35;
    thRow.eachCell((cell) => {
      cell.font = { bold: true, size: 11, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    const trainerGroups = {};
    participants.forEach(p => {
      const key = `${p.agency || 'Unknown'}|||${p.trainer_name || 'Unknown'}`;
      if (!trainerGroups[key]) {
        trainerGroups[key] = {
          agency: p.agency || '—',
          trainer: p.trainer_name || '—',
          rows: []
        };
      }
      trainerGroups[key].rows.push(p);
    });

    const sortedTrainerGroups = Object.values(trainerGroups).sort((a, b) => {
      if (a.agency !== b.agency) return a.agency.localeCompare(b.agency);
      return a.trainer.localeCompare(b.trainer);
    });

    let tTotElig = 0;
    let tL1 = { elig: 0, comp: 0, pass: 0 };
    let tL2 = { elig: 0, comp: 0, pass: 0 };

    sortedTrainerGroups.forEach((group, idx) => {
      const rows = group.rows;
      const l1Rows = rows.filter(p => p.level === 'L1');
      const l2Rows = rows.filter(p => p.level === 'L2');

      const l1Stats = getStats(l1Rows);
      const l2Stats = getStats(l2Rows);

      tTotElig += rows.length;
      tL1.elig += l1Stats.eligible; tL1.comp += l1Stats.completed; tL1.pass += l1Stats.pass;
      tL2.elig += l2Stats.eligible; tL2.comp += l2Stats.completed; tL2.pass += l2Stats.pass;

      const row = wsTrainer.addRow({
        sn: idx + 1,
        agency: group.agency,
        trainer: group.trainer,
        tot_elig: rows.length,
        l1_elig: l1Stats.eligible,
        l1_comp: l1Stats.completed,
        l1_pass: l1Stats.pass,
        l1_pct: l1Stats.passPct,
        l2_elig: l2Stats.eligible,
        l2_comp: l2Stats.completed,
        l2_pass: l2Stats.pass,
        l2_pct: l2Stats.passPct
      });

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 8 || c === 12) cell.numFmt = '0%';
      });
      
      row.getCell('agency').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('trainer').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    const tGT = wsTrainer.addRow({
      sn: '',
      agency: '',
      trainer: '',
      tot_elig: tTotElig,
      l1_elig: tL1.elig, l1_comp: tL1.comp, l1_pass: tL1.pass, 
      l1_pct: tL1.comp > 0 ? tL1.pass / tL1.comp : 0,
      l2_elig: tL2.elig, l2_comp: tL2.comp, l2_pass: tL2.pass, 
      l2_pct: tL2.comp > 0 ? tL2.pass / tL2.comp : 0
    });

    tGT.eachCell({ includeEmpty: true }, (cell, c) => {
      cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      if (c === 8 || c === 12) cell.numFmt = '0%';
    });
    
    tGT.getCell('tot_elig').alignment = { horizontal: 'center' };

    // ==========================================
    // SHEET 3: STATUS
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');

    wsStatus.columns = [
      { header: 'SN', key: 'sn', width: 8 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'region', key: 'region', width: 10 },
      { header: 'dealer_code', key: 'dealer_code', width: 18 },
      { header: 'dealer_name', key: 'dealer_name', width: 40 },
      { header: 'city', key: 'city', width: 18 },
      { header: 'role', key: 'role', width: 12 },
      { header: 'Level', key: 'level', width: 10 },
      { header: 'name', key: 'name', width: 25 },
      { header: 'Date', key: 'date', width: 15 },
      { header: 'Trainer', key: 'trainer', width: 22 },
      { header: 'Agency', key: 'agency', width: 15 },
      { header: 'Time From', key: 'time_from', width: 12 },
      { header: 'Time TO', key: 'time_to', width: 12 },
      { header: 'Attendance', key: 'attendance', width: 15 },
      { header: 'Nexa_L1_RM&EVRM', key: 'Nexa_L1_RM_EVRM', width: 18 },
      { header: 'Nexa_L1_SRM', key: 'Nexa_L1_SRM', width: 15 },
      { header: 'Nexa_L2_RM_SRM_EVRM', key: 'Nexa_L2_RM_SRM_EVRM', width: 20 },
      { header: 'Total Score', key: 'total_score', width: 15 },
      { header: 'Overall Marks', key: 'overall_marks', width: 15 },
      { header: 'Percentage', key: 'percentage', width: 12 },
      { header: 'Final Result', key: 'final_result', width: 15 }
    ];

    const hRow = wsStatus.getRow(1);
    hRow.height = 30;
    hRow.eachCell((cell) => {
      cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    participants.forEach((p, idx) => {
      // Determine attendance state
      let attendanceStr = 'Pending';
      let isPending = true;
      
      if (p.round_status === 'Completed') {
        attendanceStr = 'Completed';
        isPending = false;
      } else if (p.round_status === 'In Progress') {
        attendanceStr = 'In Progress';
        isPending = false;
      }

      let rmProjectScore = null;
      let srmProjectScore = null;
      let l2ProjectScore = null;

      const pRounds = projectRounds[p.project_name] || [];
      const rm = roundMap[p.mpin] || {};

      let currentProjectTotal = 0;
      pRounds.forEach(rName => {
        if (rm[rName] !== undefined && rm[rName] !== null) {
          currentProjectTotal += Number(rm[rName]);
        }
      });

      if (p.project_name === 'Nexa_L1_RM&EVRM') rmProjectScore = currentProjectTotal;
      else if (p.project_name === 'Nexa_L1_SRM') srmProjectScore = currentProjectTotal;
      else if (p.project_name === 'Nexa_L2_RM_SRM_EVRM') l2ProjectScore = currentProjectTotal;

      const configMaxMarks = projectMaxMarks[p.project_name] || 0;

      // If Pending, set all scores and results to empty (null)
      const finalRmScore = isPending ? null : rmProjectScore;
      const finalSrmScore = isPending ? null : srmProjectScore;
      const finalL2Score = isPending ? null : l2ProjectScore;
      const finalTotalScore = isPending ? null : currentProjectTotal;
      const finalPercentage = isPending ? null : (p.percentage || 0) / 100;
      const finalResult = isPending ? null : p.cert_status;

      const row = wsStatus.addRow({
        sn: idx + 1,
        mpin: Number(p.mpin),
        region: p.region,
        dealer_code: p.dealer_code,
        dealer_name: p.dealer_name,
        city: p.city,
        role: p.role,
        level: p.level,
        name: p.name,
        date: toExcelDateOnly(date),
        trainer: p.trainer_name || '—',
        agency: p.agency || '—',
        time_from: p.time_from,
        time_to: p.time_to,
        attendance: attendanceStr,
        
        Nexa_L1_RM_EVRM: finalRmScore,
        Nexa_L1_SRM: finalSrmScore,
        Nexa_L2_RM_SRM_EVRM: finalL2Score,
        total_score: finalTotalScore,
        overall_marks: configMaxMarks, 
        percentage: finalPercentage, 
        final_result: finalResult
      });

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 10) cell.numFmt = 'dd-mmm-yy';
        
        // Apply formats only if it's a valid number
        if (c === 21 && typeof cell.value === 'number') cell.numFmt = '0%'; 
        if ((c === 19 || c === 20) && typeof cell.value === 'number') cell.numFmt = '0.00';
      });

      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('city').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    // ==========================================
    // SEND RESPONSE
    // ==========================================
    // ==========================================
    // SEND RESPONSE (Dynamic Filename)
    // ==========================================
    const nowTime = new Date();

    // Date formatting helpers
    const dateObj = new Date(date + 'T00:00:00');
    const day = dateObj.getDate();
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const month = monthNames[dateObj.getMonth()];
    const yearShort = String(dateObj.getFullYear()).slice(-2);
    
    const getSuffix = (d) => {
      if (d > 3 && d < 21) return 'th';
      switch (d % 10) {
        case 1: return 'st';
        case 2: return 'nd';
        case 3: return 'rd';
        default: return 'th';
      }
    };
    
    const formattedDate = `${day}${getSuffix(day)}_${month}_${yearShort}`;

    // API Hit Time formatting
    let hours = nowTime.getHours();
    const minutes = String(nowTime.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'pm' : 'am';
    hours = hours % 12;
    hours = hours ? hours : 12; 
    const formattedTime = `${hours}.${minutes}${ampm}`;

    const filename = `Nexa Contest Main Round _${formattedDate} till ${formattedTime}.xlsx`;
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportNexaDailyReport]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.exportNexaOverallResult = async (req, res) => {
  try {
    const nexaProjects = ['Nexa_L1_RM&EVRM', 'Nexa_L1_SRM', 'Nexa_L2_RM_SRM_EVRM'];

    // 1. FETCH PARTICIPANTS
    const [participants] = await pool.query(
      `SELECT p.*, 
              d.round_status, d.status AS cert_status, d.marks AS total_score, d.percentage,
              t.name AS trainer_name, t.agency
       FROM participants p
       LEFT JOIN dashboard d ON d.mpin = p.mpin
       LEFT JOIN trainers t ON t.username = p.trainer_id
       WHERE p.project_name IN (?)
       ORDER BY p.region, p.date, STR_TO_DATE(p.time_from, '%h:%i %p'), p.mpin`,
      [nexaProjects]
    );

    if (!participants.length) {
      return res.status(404).json({ success: false, error: 'No data found for these projects' });
    }

    // 2. FETCH ROUND SCORES
    const mpins = participants.map(p => p.mpin);
    const [rounds] = await pool.query(
      `SELECT mpin, round_name, score FROM participant_rounds WHERE mpin IN (?)`,
      [mpins]
    );

    const roundMap = {};
    rounds.forEach(r => {
      (roundMap[r.mpin] ||= {})[r.round_name] = r.score !== null ? Number(r.score) : null;
    });

    // 3. FETCH ROUND CONFIG
    const [configs] = await pool.query(
      `SELECT project_name, rounds, total_score FROM project_round_config WHERE project_name IN (?)`,
      [nexaProjects]
    );

    const projectRounds = {};
    const projectMaxMarks = {};
    
    configs.forEach(c => {
      const parsed = typeof c.rounds === 'string' ? JSON.parse(c.rounds) : c.rounds;
      projectRounds[c.project_name] = parsed.map(r => r.name);
      projectMaxMarks[c.project_name] = Number(c.total_score) || 0;
    });

    const wb = new ExcelJS.Workbook();

    // 4. DYNAMICALLY EXTRACT ROLES
    const l1RolesSet = new Set();
    const l2RolesSet = new Set();

    participants.forEach(p => {
      if (p.level === 'L1' && p.role) l1RolesSet.add(p.role.trim());
      if (p.level === 'L2' && p.role) l2RolesSet.add(p.role.trim());
    });

    const l1Roles = Array.from(l1RolesSet).sort();
    const l2Roles = Array.from(l2RolesSet).sort();

    // ==========================================
    // SHEET 1: SUMMARY
    // ==========================================
    const wsSummary = wb.addWorksheet('Summary');

    const h1 = ['Date', 'Region'];
    const h2 = ['', ''];

    // ✅ L1 Headers (Merged across roles + Total)
    h1.push('L1 Total Registered', ...Array(l1Roles.length).fill('')); 
    h2.push(...l1Roles, 'Total');
    
    h1.push('L1 Total Completed', ...Array(l1Roles.length).fill('')); 
    h2.push(...l1Roles, 'Total');
    
    h1.push('L1 Total Pass', ...Array(l1Roles.length).fill('')); 
    h2.push(...l1Roles, 'Total');
    
    h1.push('L1 Pass % on Completed');
    h2.push('');

    // ✅ L2 Headers (Merged across roles + Total)
    h1.push('L2 Total Registered', ...Array(l2Roles.length).fill(''));
    h2.push(...l2Roles, 'Total');
    
    h1.push('L2 Total Completed', ...Array(l2Roles.length).fill(''));
    h2.push(...l2Roles, 'Total');
    
    h1.push('L2 Total Pass', ...Array(l2Roles.length).fill(''));
    h2.push(...l2Roles, 'Total');
    
    h1.push('L2 Pass % on Completed');
    h2.push('');

    // Overall Headers
    h1.push('Overall(l1&l2)', '', '', '', '');
    h2.push('Total Registered', 'Total Completed', 'Total Absent', 'Total Pass', 'Pass % On Completion');

    wsSummary.addRow(h1);
    wsSummary.addRow(h2);

    wsSummary.mergeCells('A1:A2');
    wsSummary.mergeCells('B1:B2');

    let currentCol = 3;
    const mergeGroup = (roleCount, isSingle = false) => {
      if (!isSingle && roleCount > 1) {
        wsSummary.mergeCells(1, currentCol, 1, currentCol + roleCount - 1);
      }
      currentCol += roleCount;
    };

    // L1 Merges
    mergeGroup(l1Roles.length + 1); // Registered
    mergeGroup(l1Roles.length + 1); // Completed
    mergeGroup(l1Roles.length + 1); // Pass
    mergeGroup(1, true);            // Pass %
    
    // L2 Merges
    mergeGroup(l2Roles.length + 1); // Registered
    mergeGroup(l2Roles.length + 1); // Completed
    mergeGroup(l2Roles.length + 1); // Pass
    mergeGroup(1, true);            // Pass %
    
    // Overall Merges
    mergeGroup(5);

    [1, 2].forEach(rowNum => {
      wsSummary.getRow(rowNum).eachCell({ includeEmpty: true }, (cell) => {
        cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
    });

    // Group by REGION
    const regionGroups = {};
    participants.forEach(p => {
      if (!regionGroups[p.region]) regionGroups[p.region] = { region: p.region, rows: [] };
      regionGroups[p.region].rows.push(p);
    });

    const sortedRegions = Object.values(regionGroups).sort((a, b) => a.region.localeCompare(b.region));

    const gt = {
      l1_reg: {}, l1_comp: {}, l1_pass: {}, l1_reg_t: 0, l1_comp_t: 0, l1_pass_t: 0,
      l2_reg: {}, l2_comp: {}, l2_pass: {}, l2_reg_t: 0, l2_comp_t: 0, l2_pass_t: 0,
      ov_reg: 0, ov_comp: 0, ov_abs: 0, ov_pass: 0
    };
    
    l1Roles.forEach(r => { gt.l1_reg[r] = 0; gt.l1_comp[r] = 0; gt.l1_pass[r] = 0; });
    l2Roles.forEach(r => { gt.l2_reg[r] = 0; gt.l2_comp[r] = 0; gt.l2_pass[r] = 0; });

    const formatDateRange = (dateStrings) => {
      const uniqueDates = [...new Set(dateStrings)].sort();
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      
      const datesInfo = uniqueDates.map(dStr => {
        const [y, m, d] = dStr.split('-').map(Number);
        return { year: y, month: m, day: d };
      });

      if (datesInfo.length === 1) {
        const d = datesInfo[0];
        return `${d.day}-${months[d.month - 1]}-${String(d.year).slice(-2)}`;
      } else {
        const month = months[datesInfo[0].month - 1];
        const year = String(datesInfo[0].year).slice(-2);
        const days = datesInfo.map(d => d.day).join(' & ');
        return `${days} ${month}-${year}`;
      }
    };

    // Pre-calculate exact column indexes for percentage columns
    const l1PctCol = 2 + (l1Roles.length + 1) * 3 + 1;
    const l2PctCol = l1PctCol + (l2Roles.length + 1) * 3 + 1;
    const ovPctCol = l2PctCol + 5;

    sortedRegions.forEach(group => {
      const rows = group.rows;
      const dateStrings = rows.map(p => String(p.date).slice(0, 10));
      const formattedDate = formatDateRange(dateStrings);

      const l1Rows = rows.filter(r => r.level === 'L1');
      const l2Rows = rows.filter(r => r.level === 'L2');

      const getCount = (data, rolesList, condition) => {
        const counts = {};
        rolesList.forEach(r => counts[r] = 0);
        let total = 0;
        data.forEach(p => {
          if (condition(p)) {
            const roleKey = p.role ? p.role.trim() : '';
            if (counts[roleKey] !== undefined) {
              counts[roleKey]++;
              total++;
            }
          }
        });
        return { counts, total };
      };

      const isComp = (p) => p.round_status === 'Completed';
      const isPass = (p) => p.round_status === 'Completed' && p.cert_status === 'Pass';

      const l1_reg = getCount(l1Rows, l1Roles, () => true);
      const l1_comp = getCount(l1Rows, l1Roles, isComp);
      const l1_pass = getCount(l1Rows, l1Roles, isPass);

      const l2_reg = getCount(l2Rows, l2Roles, () => true);
      const l2_comp = getCount(l2Rows, l2Roles, isComp);
      const l2_pass = getCount(l2Rows, l2Roles, isPass);

      const total_reg = rows.length;
      const total_comp = rows.filter(isComp).length;
      const total_abs = total_reg - total_comp;
      const total_pass = rows.filter(isPass).length;

      l1Roles.forEach(r => {
        gt.l1_reg[r] += l1_reg.counts[r]; gt.l1_comp[r] += l1_comp.counts[r]; gt.l1_pass[r] += l1_pass.counts[r];
      });
      gt.l1_reg_t += l1_reg.total; gt.l1_comp_t += l1_comp.total; gt.l1_pass_t += l1_pass.total;

      l2Roles.forEach(r => {
        gt.l2_reg[r] += l2_reg.counts[r]; gt.l2_comp[r] += l2_comp.counts[r]; gt.l2_pass[r] += l2_pass.counts[r];
      });
      gt.l2_reg_t += l2_reg.total; gt.l2_comp_t += l2_comp.total; gt.l2_pass_t += l2_pass.total;

      gt.ov_reg += total_reg; gt.ov_comp += total_comp; gt.ov_abs += total_abs; gt.ov_pass += total_pass;

      const rowData = [formattedDate, group.region];
      
      // L1 Counts
      l1Roles.forEach(r => rowData.push(l1_reg.counts[r])); rowData.push(l1_reg.total);
      l1Roles.forEach(r => rowData.push(l1_comp.counts[r])); rowData.push(l1_comp.total);
      l1Roles.forEach(r => rowData.push(l1_pass.counts[r])); rowData.push(l1_pass.total);
      rowData.push(l1_comp.total > 0 ? l1_pass.total / l1_comp.total : 0);

      // L2 Counts
      l2Roles.forEach(r => rowData.push(l2_reg.counts[r])); rowData.push(l2_reg.total);
      l2Roles.forEach(r => rowData.push(l2_comp.counts[r])); rowData.push(l2_comp.total);
      l2Roles.forEach(r => rowData.push(l2_pass.counts[r])); rowData.push(l2_pass.total);
      rowData.push(l2_comp.total > 0 ? l2_pass.total / l2_comp.total : 0);

      // Overall Counts
      rowData.push(total_reg, total_comp, total_abs, total_pass, total_comp > 0 ? total_pass / total_comp : 0);

      const row = wsSummary.addRow(rowData);

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        
        if ([l1PctCol, l2PctCol, ovPctCol].includes(c)) {
          cell.numFmt = '0%';
        }
      });
    });

    // Grand Total Row
    const gtRowData = ['Grand Total', ''];
    
    l1Roles.forEach(r => gtRowData.push(gt.l1_reg[r])); gtRowData.push(gt.l1_reg_t);
    l1Roles.forEach(r => gtRowData.push(gt.l1_comp[r])); gtRowData.push(gt.l1_comp_t);
    l1Roles.forEach(r => gtRowData.push(gt.l1_pass[r])); gtRowData.push(gt.l1_pass_t);
    gtRowData.push(gt.l1_comp_t > 0 ? gt.l1_pass_t / gt.l1_comp_t : 0);

    l2Roles.forEach(r => gtRowData.push(gt.l2_reg[r])); gtRowData.push(gt.l2_reg_t);
    l2Roles.forEach(r => gtRowData.push(gt.l2_comp[r])); gtRowData.push(gt.l2_comp_t);
    l2Roles.forEach(r => gtRowData.push(gt.l2_pass[r])); gtRowData.push(gt.l2_pass_t);
    gtRowData.push(gt.l2_comp_t > 0 ? gt.l2_pass_t / gt.l2_comp_t : 0);

    gtRowData.push(gt.ov_reg, gt.ov_comp, gt.ov_abs, gt.ov_pass, gt.ov_comp > 0 ? gt.ov_pass / gt.ov_comp : 0);

    const gtRow = wsSummary.addRow(gtRowData);

    gtRow.eachCell({ includeEmpty: true }, (cell, c) => {
      cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      if ([l1PctCol, l2PctCol, ovPctCol].includes(c)) cell.numFmt = '0%';
    });

    wsSummary.getColumn(1).width = 22;
    wsSummary.getColumn(2).width = 10;
    for (let i = 3; i <= gtRowData.length; i++) wsSummary.getColumn(i).width = 12;

    // ==========================================
    // SHEET 2: STATUS (UPDATED COLUMNS)
    // ==========================================
    const wsStatus = wb.addWorksheet('Status');

    wsStatus.columns = [
      { header: 'SN', key: 'sn', width: 8 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'region', key: 'region', width: 10 },
      { header: 'dealer_code', key: 'dealer_code', width: 18 },
      { header: 'dealer_name', key: 'dealer_name', width: 40 },
      { header: 'city', key: 'city', width: 18 },
      { header: 'role', key: 'role', width: 12 },
      { header: 'Level', key: 'level', width: 10 },
      { header: 'name', key: 'name', width: 25 },
      { header: 'Date', key: 'date', width: 15 },
      { header: 'Trainer', key: 'trainer', width: 22 },
      { header: 'Agency', key: 'agency', width: 15 },
      { header: 'Time From', key: 'time_from', width: 12 },
      { header: 'Time TO', key: 'time_to', width: 12 },
      { header: 'Attendance', key: 'attendance', width: 15 },
      { header: 'Nexa_L1_RM&EVRM', key: 'Nexa_L1_RM_EVRM', width: 18 },
      { header: 'Nexa_L1_SRM', key: 'Nexa_L1_SRM', width: 15 },
      { header: 'Nexa_L2_RM_SRM_EVRM', key: 'Nexa_L2_RM_SRM_EVRM', width: 20 },
      { header: 'Total Score', key: 'total_score', width: 15 },
      { header: 'Overall Marks', key: 'overall_marks', width: 15 },
      { header: 'Percentage', key: 'percentage', width: 12 },
      { header: 'L', key: 'result', width: 10 } 
    ];

    const hRow = wsStatus.getRow(1);
    hRow.height = 30;
    hRow.eachCell((cell) => {
      cell.font = { bold: true, size: 10, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    const sortedParticipants = [...participants].sort((a, b) => {
      const dateCompare = new Date(b.date) - new Date(a.date);
      if (dateCompare !== 0) return dateCompare;
      return a.region.localeCompare(b.region);
    });

    sortedParticipants.forEach((p, idx) => {
      let attendanceStr = 'Pending';
      let isPending = true;
      
      if (p.round_status === 'Completed') {
        attendanceStr = 'Completed';
        isPending = false;
      } else if (p.round_status === 'In Progress') {
        attendanceStr = 'In Progress';
        isPending = false;
      }

      let projectScoreRmEvrm = null; 
      let projectScoreSrm = null; 
      let projectScoreL2 = null;

      const pRounds = projectRounds[p.project_name] || [];
      const rm = roundMap[p.mpin] || {};

      let currentProjectTotal = 0;
      pRounds.forEach(rName => {
        if (rm[rName] !== undefined && rm[rName] !== null) {
          currentProjectTotal += Number(rm[rName]);
        }
      });

      if (p.project_name === 'Nexa_L1_RM&EVRM') projectScoreRmEvrm = currentProjectTotal;
      else if (p.project_name === 'Nexa_L1_SRM') projectScoreSrm = currentProjectTotal;
      else if (p.project_name === 'Nexa_L2_RM_SRM_EVRM') projectScoreL2 = currentProjectTotal;

      const configMaxMarks = projectMaxMarks[p.project_name] || 0;

      const finalScoreRmEvrm = isPending ? null : projectScoreRmEvrm;
      const finalScoreSrm = isPending ? null : projectScoreSrm;
      const finalScoreL2 = isPending ? null : projectScoreL2;
      const finalTotalScore = isPending ? null : currentProjectTotal;
      const finalPercentage = isPending ? null : (p.percentage || 0) / 100;
      const finalResult = isPending ? null : p.cert_status;

      const row = wsStatus.addRow({
        sn: idx + 1,
        mpin: Number(p.mpin),
        region: p.region,
        dealer_code: p.dealer_code,
        dealer_name: p.dealer_name,
        city: p.city,
        role: p.role,
        level: p.level,
        name: p.name,
        date: String(p.date).slice(0, 10),
        trainer: p.trainer_name || '—',
        agency: p.agency || '—',
        time_from: p.time_from,
        time_to: p.time_to,
        attendance: attendanceStr, 
        
        Nexa_L1_RM_EVRM: finalScoreRmEvrm,
        Nexa_L1_SRM: finalScoreSrm,
        Nexa_L2_RM_SRM_EVRM: finalScoreL2,
        
        total_score: finalTotalScore,
        overall_marks: configMaxMarks, 
        percentage: finalPercentage, 
        result: finalResult
      });

      row.eachCell({ includeEmpty: true }, (cell, c) => {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (c === 10) cell.numFmt = 'dd-mmm-yy';
        
        if (c === 21 && typeof cell.value === 'number') cell.numFmt = '0%'; 
        if ([19, 20].includes(c) && typeof cell.value === 'number') cell.numFmt = '0.00';
      });

      row.getCell('dealer_name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('name').alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell('city').alignment = { vertical: 'middle', horizontal: 'left' };
    });

    const filename = `NEXA_R2_Consolidated report.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportNexaOverallResult]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.downloadRound1Sample = async (req, res) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Round 1 Template');

    ws.columns = [
      { header: 'ROUND 1 DATE', key: 'date', width: 18 },
      { header: 'Level', key: 'level', width: 10 },
      { header: 'REGION', key: 'region', width: 10 }, // Added after Level
      { header: 'Project Name', key: 'project_name', width: 20 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'DEALER CODE', key: 'dealer_code', width: 15 },
      { header: 'Dealer City', key: 'city', width: 18 },
      { header: 'DEALER NAME', key: 'dealer_name', width: 35 },
      { header: 'NAME', key: 'name', width: 25 },
      { header: 'Role', key: 'role', width: 18 },
      { header: 'Appeared Status', key: 'appeared_status', width: 18 },
      { header: 'Product', key: 'Product', width: 12 },
      { header: 'Advance Technology', key: 'Advance Technology', width: 20 },
      { header: 'VAS', key: 'VAS', width: 10 },
      { header: 'Soft Skills', key: 'Soft Skills', width: 12 },
      { header: 'Total-R1', key: 'total_r1', width: 12 },
      { header: 'Result', key: 'result', width: 15 } 
    ];

    const headerRow = ws.getRow(1);
    headerRow.height = 30;
    headerRow.eachCell((cell, colNumber) => {
      cell.font = { bold: true, color: { argb: 'FF000000' } };
      if (colNumber > 11 && colNumber < 16) {
         cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } }; 
      } else {
         cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      }
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    ws.addRow({
      date: '18-Sep-26', level: 'L1', region: 'C1', project_name: 'Arena L1',
      mpin: '730347', dealer_code: '08D6-08', city: 'DELHI', dealer_name: 'RANA MOTORS PVT LTD', 
      name: 'ASHISH SALUJA', role: 'Sales Captain', appeared_status: 'Appeared',
      Product: 24, 'Advance Technology': 2, VAS: 2, 'Soft Skills': 2, total_r1: 30, result: 'Pass'
    });

    // Dropdown for Appeared Status
    ws.dataValidations.add('K2:K5000', {
      type: 'list', allowBlank: false,
      formulae: ['"Appeared,Not Appeared"']
    });

    // Dropdown for Result
    ws.dataValidations.add('Q2:Q5000', {
      type: 'list', allowBlank: true,
      formulae: ['"Pass,Fail"']
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Round_1_Template.xlsx"');
    
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.importRound1 = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Excel file required' });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer);
    const ws = wb.worksheets[0];
    
    const baseHeaders = [
      'round 1 date', 'level', 'region', 'project name', 'mspin', 'dealer code', 
      'dealer city', 'dealer name', 'name', 'role', 'appeared status', 'total-r1', 'result'
    ];
    
    const headerMap = {};
    const dynamicCategories = [];

    ws.getRow(1).eachCell((cell, colNumber) => {
      if (!cell.value) return;
      const headerName = String(cell.value).trim();
      const lowerHeader = headerName.toLowerCase();

      if (baseHeaders.includes(lowerHeader)) {
        headerMap[lowerHeader] = colNumber;
      } else {
        headerMap[lowerHeader] = colNumber;
        dynamicCategories.push({ name: headerName, col: colNumber });
      }
    });

    const updates = [];

    ws.eachRow((row, rowNo) => {
      if (rowNo === 1) return;

      const getValue = (headerName) => {
        const col = headerMap[headerName.toLowerCase()];
        return col ? row.getCell(col).value : null;
      };

      const mpin = String(getValue('MSPIN') || '').trim();
      if (!mpin) return;

      const rawDate = getValue('ROUND 1 DATE');
      let dateVal = null;
      if (rawDate instanceof Date) dateVal = rawDate.toISOString().slice(0, 10);
      else if (rawDate) {
        const d = new Date(rawDate);
        if (!isNaN(d)) dateVal = d.toISOString().slice(0, 10);
      }

      const project_name = String(getValue('Project Name') || '').trim();
      const level = String(getValue('Level') || '').trim();
      const region = String(getValue('Region') || '').trim();
      const dealer_code = String(getValue('DEALER CODE') || '').trim();
      const city = String(getValue('Dealer City') || '').trim();
      const dealer_name = String(getValue('DEALER NAME') || '').trim();
      const role = String(getValue('Role') || '').trim();
      
      const status = String(getValue('Appeared Status') || '').trim();
      const appeared_status = status === 'Appeared' ? 'Appeared' : 'Not Appeared';
      
      let result = String(getValue('Result') || '').trim();
      if (!['Pass', 'Fail'].includes(result)) {
        result = null; 
      }

      const rawTotalR1 = getValue('Total-R1');
      let total_r1 = null;
      if (rawTotalR1 !== null && rawTotalR1 !== '') {
        total_r1 = Number(rawTotalR1);
      }

      let category_score = null;
      if (appeared_status === 'Appeared' && dynamicCategories.length > 0) {
        const scoreObj = {};
        dynamicCategories.forEach(cat => {
          const scoreVal = Number(row.getCell(cat.col).value) || 0;
          scoreObj[cat.name] = scoreVal;
        });
        category_score = JSON.stringify(scoreObj); 
      }

      updates.push({
        mpin, project_name, level, region, dateVal, dealer_code, city, 
        dealer_name, role, appeared_status, category_score, total_r1, result
      });
    });

    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No valid data found' });
    }

    let insertedCount = 0;
    let updatedCount = 0;

    // Loop through records and check if they exist
    for (const r of updates) {
      const [existing] = await pool.query(
        `SELECT mpin FROM round_1 WHERE mpin = ? LIMIT 1`,
        [r.mpin]
      );

      if (existing.length > 0) {
        // --- UPDATE ---
        await pool.query(
          `UPDATE round_1 SET
             project_name = ?, level = ?, region = ?, round_1_date = ?,
             dealer_code = ?, city = ?, dealer_name = ?, role = ?,
             appeared_status = ?, category_score = ?, total_r1 = ?, result = ?
           WHERE mpin = ?`,
          [
            r.project_name, r.level, r.region, r.dateVal, 
            r.dealer_code, r.city, r.dealer_name, r.role, 
            r.appeared_status, r.category_score, r.total_r1, r.result,
            r.mpin
          ]
        );
        updatedCount++;
      } else {
        // --- INSERT ---
        await pool.query(
          `INSERT INTO round_1 
             (mpin, project_name, level, region, round_1_date, dealer_code, city, dealer_name, role, appeared_status, category_score, total_r1, result)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.mpin, r.project_name, r.level, r.region, r.dateVal, 
            r.dealer_code, r.city, r.dealer_name, r.role, 
            r.appeared_status, r.category_score, r.total_r1, r.result
          ]
        );
        insertedCount++;
      }
    }

    res.json({ 
      success: true, 
      message: `Import complete: ${insertedCount} inserted, ${updatedCount} updated.`,
      total: updates.length
    });

  } catch (err) {
    console.error('[importRound1]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.downloadMainRoundTemplate = async (req, res) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Rounds Import');

    ws.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'MSPIN', key: 'mpin', width: 15 },
      { header: 'Round Name', key: 'round_name', width: 20 },
      { header: 'Trainer Username', key: 'trainer_id', width: 20 },
      { header: 'Start Time', key: 'start_time', width: 22 },
      { header: 'End Time', key: 'end_time', width: 22 },
      { header: 'Score', key: 'score', width: 10 },
      { header: 'Trainer Name', key: 'trainer_name', width: 25 },
      { header: 'Agency', key: 'agency', width: 15 }
    ];

    // --- HEADER STYLING ---
    const headerRow = ws.getRow(1);
    headerRow.height = 30;
    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FF000000' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    // --- FORCE TIME COLUMNS TO TEXT FORMAT ---
    // This prevents Excel from auto-converting the dates
    ws.getColumn(5).numFmt = '@'; // Start Time
    ws.getColumn(6).numFmt = '@'; // End Time

    // --- ADD SAMPLE ROW ---
    ws.addRow({
      sno: 1,
      mpin: '1341632',
      round_name: 'Round 2A',
      trainer_id: 'Hmmanand',
      start_time: '2026-09-15 21:23:15',
      end_time: '2026-09-15 21:42:15',
      score: 30,
      trainer_name: 'Anand Mani',
      agency: 'HMM'
    });

    // Style the sample row
    ws.getRow(2).eachCell((cell) => {
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Participant_Rounds_Template.xlsx"');
    
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[downloadTemplate]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};
exports.importMainRoundRecords = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Excel file required' });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer);
    const ws = wb.worksheets[0];
    
    const headerMap = {};
    ws.getRow(1).eachCell((cell, colNumber) => {
      if (cell.value) headerMap[String(cell.value).trim().toLowerCase()] = colNumber;
    });

    const roundsData = [];
    const uniqueTrainers = new Map(); 
    const dateUpdates = new Set(); // <-- Short & Simple: Store "mpin|YYYY-MM-DD"

    const formatDateTime = (val) => {
      if (!val) return null;
      let d = val instanceof Date ? val : new Date(val);
      if (isNaN(d)) return String(val).trim(); 
      const pad = (num) => String(num).padStart(2, '0');
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    };

    // 1. Parse Data
    ws.eachRow((row, rowNo) => {
      if (rowNo === 1) return;

      const getValue = (headerName) => {
        const col = headerMap[headerName.toLowerCase()];
        return col ? row.getCell(col).value : null;
      };

      const mpin = String(getValue('MSPIN') || '').trim();
      const round_name = String(getValue('Round Name') || '').trim();
      const trainer_id = String(getValue('Trainer Username') || '').trim();
      
      if (!mpin || !round_name || !trainer_id) return;

      const start_time = formatDateTime(getValue('Start Time'));
      const end_time = formatDateTime(getValue('End Time'));
      const score = (getValue('Score') !== null && getValue('Score') !== '') ? Number(getValue('Score')) : null;

      roundsData.push([mpin, trainer_id, round_name, start_time, score, end_time]);

      // --- NEW: Collect unique date updates safely ---
      if (start_time) {
        dateUpdates.add(`${mpin}|${start_time.slice(0, 10)}`);
      }
      // ------------------------------------------------

      if (!uniqueTrainers.has(trainer_id)) {
        const tName = String(getValue('Trainer Name') || '').trim() || trainer_id; 
        const tAgency = String(getValue('Agency') || '').trim() || null;
        uniqueTrainers.set(trainer_id, { name: tName, agency: tAgency });
      }
    });

    if (roundsData.length === 0) return res.status(400).json({ success: false, error: 'No data' });

    // 2. Insert/Update Trainers (Bulk)
    const trainerValues = Array.from(uniqueTrainers.entries()).map(([u, i]) => [u, i.name, i.agency, 'active']);
    if (trainerValues.length > 0) {
      await pool.query(`INSERT IGNORE INTO trainers (username, name, agency, status) VALUES ?`, [trainerValues]);
    }

    // 3. Insert Rounds (Bulk)
    await pool.query(`INSERT INTO participant_rounds (mpin, trainer_id, round_name, start_time, score, end_time) VALUES ?`, [roundsData]);

    // 4. Update Dates (Simple Loop)
    for (const item of dateUpdates) {
      const [m, d] = item.split('|');
      await pool.query(`UPDATE participants SET date = ? WHERE mpin = ? AND DATE(date) != ?`, [d, m, d]);
    }

    res.json({ success: true, message: `Imported ${roundsData.length} rounds.` });

  } catch (err) {
    console.error('[importMainRoundRecords]', err);
    res.status(500).json({ success: false, error: err.message });
  }
};


exports.exportTrainerSummary = async (req, res) => {
  try {
    const { project, date } = req.query;

    if (!project) {
      return res.status(400).json({
        success: false,
        error: 'Project query parameter is required'
      });
    }

    // ==========================================
    // 1. FETCH TRAINER SUMMARY
    // ==========================================

    let sql = `
      SELECT
          t.username AS trainer_username,
          t.name AS trainer_name,
          t.agency,

          -- Total Assigned from participants
          COUNT(DISTINCT p.mpin) AS total_assigned,

          -- Appeared from dashboard
          COUNT(DISTINCT CASE
            WHEN d.round_status IN ('Completed', 'In Progress')
            THEN p.mpin
          END) AS total_appeared,

          -- Completed from dashboard
          COUNT(DISTINCT CASE
            WHEN d.round_status = 'Completed'
            THEN p.mpin
          END) AS total_completed,

          -- Certified from dashboard
          COUNT(DISTINCT CASE
            WHEN d.status = 'Pass'
            THEN p.mpin
          END) AS total_certified,

          ROUND(AVG(d.percentage), 2) AS avg_percentage,

          ROUND(AVG(d.total_secs), 0) AS avg_secs

      FROM participants p

      JOIN trainers t
        ON t.username = p.trainer_id

      LEFT JOIN dashboard d
        ON d.mpin = p.mpin
       AND d.project_name = ?

      WHERE p.project_name = ?
    `;

    const params = [project, project];

    // Date filter
    if (date) {
      sql += ` AND p.date = ?`;
      params.push(date);
    }

    sql += `
      GROUP BY
        t.username,
        t.name,
        t.agency

      ORDER BY t.name
    `;

    const [summaryData] = await pool.query(sql, params);

    if (!summaryData.length) {
      return res.status(404).json({
        success: false,
        error: 'No data found for this criteria'
      });
    }

    // ==========================================
    // 2. CREATE EXCEL WORKBOOK
    // ==========================================

    const wb = new ExcelJS.Workbook();

    // ==========================================
    // SHEET 1: TRAINER SUMMARY
    // ==========================================

    const wsSummary = wb.addWorksheet('Trainer Summary');

    wsSummary.columns = [
      { header: 'S.NO.', key: 'sno', width: 8 },
      { header: 'TRAINER NAME', key: 'trainer_name', width: 25 },
      { header: 'USERNAME', key: 'trainer_username', width: 20 },
      { header: 'AGENCY', key: 'agency', width: 25 },
      { header: 'TOTAL ASSIGNED', key: 'total_assigned', width: 15 },
      { header: 'APPEARED', key: 'total_appeared', width: 15 },
      { header: 'COMPLETED', key: 'total_completed', width: 15 },
      { header: 'CERTIFIED (PASS)', key: 'total_certified', width: 18 },
      { header: 'PASS RATE (%)', key: 'pass_rate', width: 15 },
      { header: 'AVG PERCENTAGE', key: 'avg_percentage', width: 18 },
      { header: 'AVG TIME / PARTICIPANT', key: 'avg_time_str', width: 22 }
    ];

    // ==========================================
    // HEADER FORMATTING
    // ==========================================

    const hRow1 = wsSummary.getRow(1);

    hRow1.height = 30;

    hRow1.eachCell(cell => {
      cell.font = {
        bold: true,
        size: 10,
        color: { argb: 'FF000000' }
      };

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD9D9D9' }
      };

      cell.alignment = {
        vertical: 'middle',
        horizontal: 'center',
        wrapText: true
      };

      cell.border = {
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' }
      };
    });

    // ==========================================
    // 3. ADD TRAINER DATA
    // ==========================================

    summaryData.forEach((row, idx) => {

      const totalAppeared = Number(row.total_appeared) || 0;
      const totalCertified = Number(row.total_certified) || 0;

      const passRate = totalAppeared > 0
        ? totalCertified / totalAppeared
        : 0;

      const avgSecs = Number(row.avg_secs) || 0;

      const hrs = String(
        Math.floor(avgSecs / 3600)
      ).padStart(2, '0');

      const mins = String(
        Math.floor((avgSecs % 3600) / 60)
      ).padStart(2, '0');

      const secs = String(
        Math.floor(avgSecs % 60)
      ).padStart(2, '0');

      const avgTimeStr = `${hrs}:${mins}:${secs}`;

      const r = wsSummary.addRow({
        sno: idx + 1,

        trainer_name: row.trainer_name,
        trainer_username: row.trainer_username,
        agency: row.agency || '—',

        total_assigned: Number(row.total_assigned) || 0,
        total_appeared: totalAppeared,
        total_completed: Number(row.total_completed) || 0,
        total_certified: totalCertified,

        pass_rate: passRate,

        avg_percentage: Number(row.avg_percentage) || 0,

        avg_time_str: avgTimeStr
      });

      // Row formatting
      r.eachCell({ includeEmpty: true }, cell => {
        cell.alignment = {
          vertical: 'middle',
          horizontal: 'center'
        };

        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'thin' },
          right: { style: 'thin' }
        };
      });

      r.getCell('trainer_name').alignment = {
        vertical: 'middle',
        horizontal: 'left'
      };

      r.getCell('agency').alignment = {
        vertical: 'middle',
        horizontal: 'left'
      };

      r.getCell('pass_rate').numFmt = '0.00%';

      r.getCell('avg_percentage').numFmt = '0.00"%"';
    });

    // ==========================================
    // 4. EXPORT EXCEL FILE
    // ==========================================

    const safeProject = String(project).replace(/[^a-z0-9]+/gi, '_');

    const dateStr = date ? `_${date}` : '';

    const filename = `Trainer_Summary_${safeProject}${dateStr}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`
    );

    await wb.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error('[exportTrainerSummary]', err);

    res.status(500).json({
      success: false,
      error: err.message
    });
  }
};
