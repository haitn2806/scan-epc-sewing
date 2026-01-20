const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const log = require("electron-log");
const sql = require("mssql");



const Datastore = require("nedb");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { autoUpdater } = require("electron-updater");  // 👈 thiếu dòng này
const dns = require("dns");


// Lấy đường dẫn userData (AppData/Roaming trên Windows)
const envPath = "C:\\scan-epc\\.env";   // 👈 đường dẫn tuyệt đối tới file .env
require("dotenv").config({ path: envPath });

// require("dotenv").config({ path: `${__dirname}/.env` });


autoUpdater.autoDownload = false;

autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = "debug";
log.info("App starting...");

app.whenReady().then(() => {
  createWindow();

  if (app.isPackaged) {
    // chỉ check thôi, không download
    autoUpdater.checkForUpdates();  
  }

  autoUpdater.on("update-available", () => {
    // chỉ báo cho renderer là có bản mới
    mainWindow?.webContents.send("update_status", "available");
  });

  autoUpdater.on("update-not-available", () => {
    mainWindow?.webContents.send("update_status", "not-available");
  });

  autoUpdater.on("error", () => {
    mainWindow?.webContents.send("update_status", "error");
  });

  autoUpdater.on("download-progress", (progress) => {
    mainWindow?.webContents.send("download_progress", progress);
  });

  autoUpdater.on("update-downloaded", () => {
    mainWindow?.webContents.send("update_ready");
  });
});


const todayStr = new Date().toISOString().slice(0, 10);
// ===== Load cấu hình =====
const dbDir = path.join(__dirname, "db");
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

// 👉 Sửa dòng này để file nằm trong folder 'db'
const dbPath = path.join(dbDir, `offline_${todayStr}.db`);
const db = new Datastore({ filename: dbPath, autoload: true });

const stationNos = process.env.STATION_NO;
const factoryCodes = process.env.FACTORY_CODE;
const stationNoCus = process.env.STATION_NO_CUS;


let poolPromise;

function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(config)
      .connect()
      .then(pool => {
        console.log("✅ SQL Server connected, pool ready");
        return pool;
      })
      .catch(err => {
        poolPromise = null; // reset nếu lỗi
        console.error("❌ DB Connection Failed:", err);
        throw err;
      });
  }
  return poolPromise;
}


app.on("before-quit", async () => {
  if (poolPromise) {
    try {
      const pool = await poolPromise;
      await pool.close();
      console.log("🔒 SQL pool closed");
    } catch (err) {
      console.error("❌ Error closing pool:", err);
    }
  }
});

// ===== Lấy địa chỉ IP local =====
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const interfaceName in interfaces) {
    for (const net of interfaces[interfaceName]) {
      if (net.family === "IPv4" && !net.internal) {
        return net.address;
      }
    }
  }
  return "Không tìm thấy IP"; //no ip
}
const ipLocal = getLocalIP();



// ===== Cấu hình kết nối SQL Server =====
const config = {
  user: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  server: process.env.DB_HOST,
  database: process.env.DB_DATABASE,
  port: 1433,
  pool: {
    max: 20, // số connection tối đa cho 1 máy
    min: 0,
    idleTimeoutMillis: 30000,
  },
  options: {
    encrypt: false,
    enableArithAbort: true,
  },
  requestTimeout: 20000,
};

let mainWindow;
let isOnline = true;

// ===== Tạo cửa sổ chính =====
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1024,
    height: 768,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  mainWindow.loadFile("index.html");

}

// ===== Sự kiện app ready =====


// ===== Đóng app nếu không phải macOS =====
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});



ipcMain.handle(
  "call-stored-procedure",
  async (event, procedureName, params) => {
    try {
      // Kết nối đến SQL Server
      const pool = await getPool();

      // Tạo truy vấn với thủ tục lưu trữ
      const request = pool.request();
      params.forEach((param, index) => {
        request.input(`param${index + 1}`, param); // Thêm tham số
      });

      const result = await request.execute(procedureName); // Gọi thủ tục lưu trữ
      return result.recordset; // Trả về kết quả
    } catch (error) {
      console.error("Lỗi gọi thủ tục lưu trữ:", error.message);
      throw error;
    } finally {
       ; // Đóng kết nối
    }
  }
);

// Đếm số lượng tem bên mình
ipcMain.handle("get-data-count", async (event, factoryCode, stationNo) => {
  try {
    const pool = await getPool();
    const query = `
     DECLARE @DayNow DATETIME = CAST(GETDATE() AS DATE);

        SELECT COUNT(DISTINCT dv_RFIDrecordmst.EPC_Code) AS dataCounts
FROM dv_RFIDrecordmst
WHERE 
    FC_server_code = @FactoryCode
    AND record_time > @DayNow
    AND stationNO = @StationNo;
    `;

    const result = await pool
      .request()
      .input("FactoryCode", sql.NVarChar, factoryCodes)
      .input("StationNo", sql.NVarChar, stationNos)
      .query(query);

     ;

    // Trả về số liệu đếm
    return { success: true, count: result.recordset[0].dataCounts };
  } catch (error) {
    console.error("Database query error:", error);
    return { success: false, message: error.message };
  }
});

// Tạo ngày hiện tại theo format YYYY-MM-DD
const today = new Date();
const dateString = today.toISOString().slice(0, 10); // "2025-04-26"

// Tạo đường dẫn log mới theo ngày
const logDir = path.join(__dirname, "logs");

// Kiểm tra nếu thư mục log chưa tồn tại thì tạo mới
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

ipcMain.handle("call-sp-upsert-epc", async (event, epc, stationNo) => {
  if (!isOnline) {
    try {
      const record = {
        epc,
        stationNos,
        ipLocal: "offline",
        synced: 0,
        created_at: new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString(),
      };

      const existing = await new Promise((resolve, reject) => {
        db.findOne({ epc, synced: 0 }, (err, doc) => {
          if (err) return reject(err);
          resolve(doc);
        });
      });

      if (existing) {
        console.log("Duplicate EPC (unsynced), skipping insert:", epc);
        return {
          success: false,
          message: "Duplicate EPC (unsynced), skipped.",
        };
      }

      const inserted = await new Promise((resolve, reject) => {
        db.insert(record, (err, newDoc) => {
          if (err) return reject(err);
          resolve(newDoc);
        });
      });

      console.log("Saved to NeDB successfully:", inserted);
      return { success: false, message: "Offline: Data saved locally." };
    } catch (err) {
      console.error("Error saving to NeDB:", err.message);
      return { success: false, message: "Error saving data locally." };
    }
  }

  // Nếu online, xử lý logic SQL Server
  try {
    const pool = await getPool();
    const result = await pool
      .request()
      .input("EPC", sql.NVarChar, epc)
      .input("StationNo", sql.NVarChar, stationNos)
      .input("IP", sql.NVarChar, ipLocal)
      .execute("SP_UpsertEpcRecord_phong");

    // Nếu stored procedure chạy thành công
    const now = new Date();
    const formattedNow = now
      .toLocaleString()
      .replace("T", " ")
      .substring(0, 19); // "2025-04-04 12:00:00"

    // Log kết quả procedure
    if (result.returnValue === 1) {
      console.log("Stored procedure executed successfully.");
    } else {
      console.log("Stored procedure executed with errors.");
    }

    console.log("Logged EPC to file:", epc);

    return { success: true, returnValue: result.returnValue };
  } catch (err) {
    console.error("Error executing stored procedure:", err.message);
    return { success: false, message: "Error executing stored procedure." };
  } finally {
      
  }
});

ipcMain.handle(
  "get-top-epc-records",
  async (event, factoryCode, stationNo, dayNow) => {
    try {
      const pool = await getPool();

      const query = ` 
       DECLARE @DayNow DATETIME = CAST(GETDATE() AS DATE);
        SELECT TOP 10 r.EPC_Code, r.size_code, r.mo_no, r.matchkeyid, r.created
        FROM dv_RFIDrecordmst r
        WHERE StationNo = @StationNo
          AND record_time > @DayNow
        ORDER BY COALESCE(r.updated, r.record_time) DESC;
        `;

      const result = await pool
        .request()
        .input("FactoryCode", sql.NVarChar, factoryCodes)
        .input("StationNo", sql.NVarChar, stationNos)
        .query(query);

       ;

      return { success: true, records: result.recordset };
    } catch (error) {
      console.error("Database query error:", error);
      return { success: false, message: error.message };
    }
  }
);
ipcMain.handle("get-infor", async (event, epc) => {
  try {
    const pool = await getPool();

    const query = `
      SELECT dr.mo_no, dr.size_numcode  
      FROM dv_rfidmatchmst dr 
      WHERE dr.EPC_Code = @epc
        AND dr.ri_cancel = '0';
    `;

    const result = await pool
      .request()
      .input("epc", sql.NVarChar, epc)
      .query(query);

     ;

    return { success: true, record: result.recordset[0] || null };
  } catch (error) {
    console.error("Database query error:", error);
    return { success: false, message: error.message };
  }
});

const logDeleteFilePath = path.join(logDir, "delete.log"); // Đường dẫn file log delete
// Kiểm tra nếu thư mục log chưa tồn tại thì tạo mới
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
  console.log("Created log directory:", logDir);
}

ipcMain.handle(
  "delete-epc-record",
  async (event, matchkeyid, stationNo, epcCode) => {
    try {
      console.log(matchkeyid, "keyidkeyid");
      const pool = await getPool();

      // Tạo truy vấn xóa từ bảng dv_RFIDrecordmst
      const deleteQueryMain = `
      DELETE FROM dv_RFIDrecordmst
      WHERE matchkeyid = @matchkeyid AND StationNo LIKE @StationNo
    `;

      // Tạo truy vấn xóa từ bảng dv_RFIDrecordmst_backup_Daily
      const deleteQueryBackup = `
      DELETE FROM dv_RFIDrecordmst_backup_Daily
      WHERE matchkeyid = @matchkeyid AND StationNo LIKE @StationNo
    `;

      // Thực hiện xóa trong cả hai bảng
      await pool
        .request()
        .input("matchkeyid", sql.NVarChar, matchkeyid)
        .input("StationNo", sql.NVarChar, stationNos)
        .query(deleteQueryMain);

      await pool
        .request()
        .input("matchkeyid", sql.NVarChar, matchkeyid)
        .input("StationNo", sql.NVarChar, stationNos)
        .query(deleteQueryBackup);

       ;
      const logEntry = `[${new Date().toISOString()}] Matchkeyid Deleted: ${matchkeyid}, EPC: ${epcCode}, stationNo: ${stationNo}\n`;
      fs.appendFileSync(logDeleteFilePath, logEntry);

      return { success: true };
    } catch (error) {
      console.error("Error deleting EPC record:", error.message);
      return { success: false, message: error.message };
    }
  }
);

ipcMain.handle("show-confirm-dialog", async (event, message) => {
  const result = dialog.showMessageBoxSync({
    type: "question",
    buttons: ["OK", "Cancel"],
    defaultId: 0,
    cancelId: 1,
    message: "",
    detail: message,
  });
  return result === 0;
});

ipcMain.handle("get-qty-target", async (event, message) => {
  try {
    const pool = await getPool();

    const query = `
      SELECT TOP 1 a.pr_qty 
      FROM dv_production_daily a 
      LEFT JOIN dv_rfidreader b ON a.pr_dept_code = b.dept_code
      WHERE a.pr_date = CAST(GETDATE() AS DATE)
        AND b.device_name = @StationNo;
    `;

    const result = await pool
      .request()
      .input("StationNo", sql.NVarChar, stationNos)
      .query(query);
    console.log(stationNos);

     ;

    return { success: true, record: result.recordset[0] || null };
  } catch (error) {
    console.error("Database query error:", error);
    return { success: false, message: error.message };
  }
});

//*********************Xử lý data offline**************************//

ipcMain.handle("sync-offline-data", async () => {
  try {
    if (!isOnline) {
      console.log("Network is still offline. Cannot sync.");
      return { success: false, message: "Network is offline." };
    }

    // Lấy tất cả các bản ghi offline chưa xử lý
    const rows = await new Promise((resolve, reject) => {
      db.find({}, (err, docs) => {
        if (err) return reject(err);
        resolve(docs);
      });
    });

    if (rows.length === 0) {
      console.log("No offline data to sync.");
      return { success: true, message: "No data to sync." };
    }

    const pool = await getPool();

    for (const row of rows) {
      try {
        await pool
          .request()
          .input("EPC", sql.NVarChar, row.epc)
          .input("StationNo", sql.NVarChar, row.stationNos)
          .input("IP", sql.NVarChar, row.ipLocal ?? "offline")
          .input("record_time", sql.DateTime, new Date(row.created_at))
          .execute("SP_UpsertEpcRecord_phong");

        // Xóa bản ghi sau khi insert thành công
        await new Promise((resolve, reject) => {
          db.remove({ _id: row._id }, {}, (err, numRemoved) => {
            if (err) return reject(err);
            resolve(numRemoved);
          });
        });

        console.log("Synced & removed record:", row);
      } catch (err) {
        console.error("❌ Error syncing record:", row, err.message);
        // Không xóa nếu lỗi
      }
    }

     ;
    return { success: true, message: "Sync completed successfully." };
  } catch (error) {
    console.error("❌ Error during sync:", error.message);
    return { success: false, message: error.message };
  }
});

ipcMain.handle("get-station-name", async (event, { stationNo, lang }) => {
  const langColumnMap = {
    vn: "Vietnamese",
    cn: "SimplifiedChinese",
    kh: "Khmer",
    en: "English",
  };

  const columnName = langColumnMap[lang] || "English";

  try {
   const pool = await getPool();
const result = await pool
  .request()
  .input("stationNo", sql.VarChar, stationNo)
  .query(`
    SELECT TOP 1 [${columnName}] AS StationName
    FROM dv_rfidreader
    WHERE device_name = @stationNo
  `);
    if (result.recordset.length > 0) {
      return result.recordset[0].StationName;
    } else {
      return stationNo; // fallback nếu không có
    }
  } catch (err) {
    console.error("Lỗi khi truy vấn tên station:", err);
    return stationNo;
  }
});

ipcMain.handle("get_app_version", () => {
  return app.getVersion();
});





ipcMain.on("start_update_download", () => {
  autoUpdater.downloadUpdate();
});

ipcMain.on("install_update", () => {
  autoUpdater.quitAndInstall();
});

function checkOnlineDNS() {
  const domains = ["google.com", "microsoft.com", "cloudflare.com"];
  
  return new Promise((resolve) => {
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) resolve(false);
    }, 2000);

    domains.forEach((domain) => {
      dns.lookup(domain, (err) => {
        if (!resolved && !err) {
          resolved = true;
          clearTimeout(timer);   // ✅ cleanup timeout
          resolve(true);
        }
      });
    });
  });
}

// ===== IPC để renderer hỏi trạng thái mạng =====
ipcMain.handle("get-network-status", async () => {
  isOnline = await checkOnlineDNS();
  return isOnline;
});



// ===== Hàm test network latency =====
async function testNetwork() {
   const domains = ["google.com", "microsoft.com", "cloudflare.com"];
  const trials = 10; // số lần thử liên tiếp
  const results = [];

  for (let i = 0; i < trials; i++) {
    const start = Date.now();
    try {
      await new Promise((resolve, reject) => {
        dns.lookup(domains[i % domains.length], (err) => (err ? reject(err) : resolve()));
      });
      results.push(Date.now() - start);
    } catch {
      results.push(null); // null = lỗi
    }
    await new Promise(r => setTimeout(r, 300)); // nghỉ 300ms giữa các lần
  }

  // Tính toán
  const valid = results.filter(r => r !== null);
  const failed = results.length - valid.length;

  const avg = valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
  const max = valid.length ? Math.max(...valid) : null;
  const min = valid.length ? Math.min(...valid) : null;
  const jitter = valid.length > 1
    ? Math.max(...valid.map((v, i) => i > 0 ? Math.abs(v - valid[i-1]) : 0))
    : 0;

  return {
    attempts: results.length,
    success: valid.length,
    failed,
    average: avg,
    min,
    max,
    jitter,
    unstable: failed > 0 || jitter > 100 // 100ms chênh lệch coi như chập chờn
  };
}

// ===== Hàm test database latency =====
async function testDatabase() {
  const trials = [];
  for (let i = 0; i < 3; i++) {
    const start = Date.now();
    try {
    const pool = await getPool();
await pool.request().query("SELECT 1"); 
      trials.push(Date.now() - start);
    } catch (err) {
      trials.push(null);
    }
  }

  const valid = trials.filter((t) => t !== null);
  return {
    average: valid.length
      ? valid.reduce((a, b) => a + b, 0) / valid.length
      : null,
    details: trials,
  };
}

// ===== IPC để renderer gọi chuẩn đoán =====
ipcMain.handle("run-diagnose", async () => {
  const net = await testNetwork();
  const db = await testDatabase();
  return { network: net, database: db };
});


