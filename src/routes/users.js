// Handles user login, session refresh, profile, and role routing.
import express from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { kronosDb, hrisDb, pmsDb, kronosTables, hrisTables, pmsTables } from "../config/db.js";
import authMiddleware from "../middleware/authMiddleware.js";
import { resolvePmsAuthorization, loadCurrentIdentity, assertCurrentAdminAuthorization, authorizationError, validateAssignedRows, loadCredentialIdentity, identityUser } from "../services/auth/pmsAuthorizationService.js";

const router = express.Router();

/* ================================
   HELPERS
================================ */
function encryptPass(password) {
  const method = process.env.ENCRYPT_METHOD;
  const secretKey = process.env.ENCRYPT_SECRET_KEY;
  const secretIv = process.env.ENCRYPT_SECRET_IV;

  if (!method || !secretKey || !secretIv) {
    throw new Error("Missing encryption environment variables");
  }

  const key = Buffer.from(
    crypto.createHash("sha256").update(secretKey).digest("hex"),
    "utf8",
  ).slice(0, 32);

  const iv = Buffer.from(
    crypto.createHash("sha256").update(secretIv).digest("hex").substring(0, 16),
    "utf8",
  );

  const cipher = crypto.createCipheriv(method, key, iv);

  let encrypted = cipher.update(password, "utf8", "base64");
  encrypted += cipher.final("base64");

  return Buffer.from(encrypted, "utf8").toString("base64");
}

function buildCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    domain: process.env.COOKIE_DOMAIN || undefined,
    path: "/",
  };
}

function safeString(value) {
  return String(value ?? "").trim();
}

function buildClusterName(
  accountName = "",
  ghlName = "",
  fallbackCluster = "",
) {
  const text = `${accountName} ${ghlName}`.toLowerCase();

  if (
    text.includes("cd -") ||
    text.includes("cd-") ||
    text.includes("coast dental")
  ) {
    return "Coast Dental";
  }

  if (text.includes("us visa")) {
    return "US Visa";
  }

  if (
    text.includes("sme-") ||
    text.includes("sme -") ||
    text.includes("frontsteps") ||
    text.includes("front steps")
  ) {
    return "SME";
  }

  if (text.includes("yomdel")) {
    return "Yomdel";
  }

  return fallbackCluster || "Corporate";
}

function getDashboardPath(adminAccess) {
  switch (Number(adminAccess || 0)) {
    case 7:
      return "/dashboard/superadmin";

    case 6:
      return "/dashboard/bod";

    case 5:
      return "/dashboard/om";

    case 8:
      return "/dashboard/tl";

    case 9:
      return "/dashboard/wfm/view-graphs";

    case 10:
      return "/dashboard/som";

    case 11:
      return "/frontsteps";

    default:
      return "/dashboard/agent";
  }
}

function getEmployeeDisplayName(user = {}) {
  return (
    [user.gy_emp_fname, user.gy_emp_mname, user.gy_emp_lname]
      .filter(Boolean)
      .join(" ")
      .trim() ||
    user.gy_emp_fullname ||
    user.gy_username ||
    user.gy_user_code ||
    "User"
  );
}

function getRequestIp(req) {
  return (
    req.headers["x-forwarded-for"]?.split(",")?.[0]?.trim() ||
    req.socket?.remoteAddress ||
    null
  );
}



function getMaxAgeFromExpiresIn(value) {
  if (!value) return 5000;

  if (/^\d+$/.test(String(value))) {
    return Number(value) * 1000;
  }

  const match = String(value).match(/^(\d+)(s|m|h|d)$/i);

  if (!match) return 5000;

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();

  if (unit === "s") return amount * 1000;
  if (unit === "m") return amount * 60 * 1000;
  if (unit === "h") return amount * 60 * 60 * 1000;
  if (unit === "d") return amount * 24 * 60 * 60 * 1000;

  return 5000;
}

function getTokenMetadata(token) {
  const decoded = jwt.decode(token) || {};

  const issuedAt = decoded.iat ? Number(decoded.iat) * 1000 : null;

  const expiresAt = decoded.exp ? Number(decoded.exp) * 1000 : null;

  return {
    issuedAt,
    expiresAt,
    expiresInMs:
      issuedAt && expiresAt ? Math.max(0, expiresAt - issuedAt) : null,
  };
}

function getRequestTokenMetadata(req) {
  const issuedAt = req.user?.iat ? Number(req.user.iat) * 1000 : null;

  const expiresAt = req.user?.exp ? Number(req.user.exp) * 1000 : null;

  return {
    issuedAt,
    expiresAt,
    expiresInMs:
      issuedAt && expiresAt ? Math.max(0, expiresAt - issuedAt) : null,
  };
}

function getAssignedAccountIds(assignedAccounts = []) {
  if (!Array.isArray(assignedAccounts)) return [];

  return [
    ...new Set(
      assignedAccounts
        .map((account) =>
          safeString(
            account.accountId || account.account_id || account.gy_acc_id || "",
          ),
        )
        .filter(Boolean),
    ),
  ];
}

// Loads PMS account assignments used to decide dashboard access after login.
async function getAssignedAccountsByEmployee({ gyEmpId, sibsId }) {
  if (!gyEmpId && !sibsId) return [];

  const where = [];
  const params = [];

  if (gyEmpId) {
    where.push("CAST(aa.gy_emp_id AS CHAR) = CAST(? AS CHAR)");

    params.push(gyEmpId);
  }

  if (sibsId) {
    where.push("TRIM(aa.sibs_id) = TRIM(?)");

    params.push(sibsId);
  }

  const [rows] = await hrisDb.query(
    `
    SELECT
      aa.id,
      aa.gy_emp_id AS gyEmpId,
      aa.sibs_id AS sibsId,
      aa.account_id AS accountId,
      aa.department_id AS departmentId,
      aa.admin_access AS adminAccess,
      aa.created_at AS createdAt,
      aa.updated_at AS updatedAt
    FROM ${hrisTables.assignedAccounts} aa
    WHERE ${where.join(" OR ")}
    ORDER BY aa.account_id ASC, aa.id ASC
    `,
    params,
  );

  // Only HRIS grant rows determine access. Replica account/department names
  // are optional presentation metadata, never authorization evidence.
  validateAssignedRows(rows,{employeeId:gyEmpId,employeeCode:sibsId});
  if (rows.length) {
    try {
      const accountIds=[...new Set(rows.map(r=>r.accountId).filter(v=>v!==null&&v!==undefined))];
      const departmentIds=[...new Set(rows.map(r=>r.departmentId).filter(v=>v!==null&&v!==undefined))];
      const [accounts]=accountIds.length?await hrisDb.query(`SELECT gy_acc_id,gy_acc_name,gy_acc_ghl_name,gy_dept_id FROM ${kronosTables.accounts} WHERE gy_acc_id IN (${accountIds.map(()=>'?').join(',')})`,accountIds):[[]];
      const allDepartments=[...new Set([...departmentIds,...accounts.map(r=>r.gy_dept_id).filter(v=>v!==null&&v!==undefined)])];
      const [departments]=allDepartments.length?await hrisDb.query(`SELECT id_department,name_department FROM ${kronosTables.department} WHERE id_department IN (${allDepartments.map(()=>'?').join(',')})`,allDepartments):[[]];
      const accountMap=new Map(accounts.map(r=>[String(r.gy_acc_id),r]));
      const departmentMap=new Map(departments.map(r=>[String(r.id_department),r.name_department]));
      for(const row of rows){
        const account=accountMap.get(String(row.accountId));
        row.accountName=account?.gy_acc_name;
        row.ghlName=account?.gy_acc_ghl_name;
        row.department=departmentMap.get(String(row.departmentId))||departmentMap.get(String(account?.gy_dept_id));
      }
    } catch { /* Display metadata unavailable; HRIS permissions remain valid. */ }
  }
  rows.sort((a,b)=>safeString(a.accountName).localeCompare(safeString(b.accountName)));
  return rows.map((row) => {
    const accountName = safeString(row.accountName);

    const ghlName = safeString(row.ghlName);

    const accountId = safeString(row.accountId);

    const departmentId = safeString(row.departmentId);

    const clusterName = buildClusterName(accountName, ghlName);

    return {
      id: row.id || "",

      gyEmpId: row.gyEmpId || "",
      gy_emp_id: row.gyEmpId || "",

      sibsId: row.sibsId || "",
      sibs_id: row.sibsId || "",

      accountId,
      account_id: accountId,
      gy_acc_id: accountId,

      account: accountName,
      accountName,
      gy_acc_name: accountName,

      ghlName,
      gy_acc_ghl_name: ghlName,

      departmentId,
      department_id: departmentId,
      gy_dept_id: departmentId,

      department: row.department || "",

      clusterName,
      cluster: clusterName,

      adminAccess: Number(row.adminAccess || 0),
      admin_access: Number(row.adminAccess || 0),

      createdAt: row.createdAt || "",
      updatedAt: row.updatedAt || "",
    };
  });
}

async function resolveLoginAccess(user,{assignedOnly=false,onTiming}={}) {
  const identity=await loadCredentialIdentity(user,{onTiming});
  // Replace replica metadata with the verified live identity before issuing JWTs.
  Object.assign(user,identityUser(identity));
  let assignedAccounts;
  const assignedStarted=performance.now();
  try { assignedAccounts=await getAssignedAccountsByEmployee({gyEmpId:identity.employeeId,sibsId:identity.employeeCode}); }
  catch(error) { if(error?.status===403) throw error; throw authorizationError('ASSIGNED_ACCOUNTS_UNAVAILABLE',503); }
  finally { onTiming?.('assignedAccountsMs',Math.round(performance.now()-assignedStarted)); }
  const current=await resolvePmsAuthorization(identity,{assignedRows:assignedAccounts,assignedOnly});
  return {authorization:current,assignedAccounts};
}
async function loadAccessibleInterfaces(code) {
  try {
    const [rows]=await pmsDb.execute(`SELECT interface_name FROM ${pmsTables.userAccessibleInterfaces} WHERE employee_id = ?`,[safeString(code)]);
    return (rows||[]).map(r=>r.interface_name);
  } catch { return []; }
}
function sendAuthorizationError(res,error) {
  const status=[401,403,503].includes(error?.status)?error.status:500;
  return res.status(status).json({success:false,code:error?.status?error.code:'AUTHORIZATION_SERVER_ERROR',message:status===503?'Unable to verify authorization. Please retry.':status===500?'Server error.':'Unable to authorize the current session.'});
}
async function getSessionAccess(req,user) {
  if(req.user.tokenType!=='admin') return {role:'employee',adminAccess:null,assignedAccounts:[]};
  const resolved=req.pmsAuthorization;
  if(!resolved) throw authorizationError('AUTHORIZATION_CHANGED',401);
  let assignedAccounts=[];
  if(resolved.source==='ASSIGNED_ACCOUNTS') {
    try { assignedAccounts=await getAssignedAccountsByEmployee({gyEmpId:req.user.gy_emp_id,sibsId:req.user.username}); }
    catch(error) { if(error?.status===403) throw error; throw authorizationError('ASSIGNED_ACCOUNTS_UNAVAILABLE',503); }
    // Recheck the rich response rows as well, rather than returning changed grants under an old role.
    const current=await resolvePmsAuthorization(req.pmsIdentity||resolved.identity||await loadCurrentIdentity(req.user),{assignedRows:assignedAccounts,assignedOnly:true});
    assertCurrentAdminAuthorization(req.user,current);
  } else {
    user.accountId=resolved.kronosAccountId;
    user.account=resolved.kronosAccountName;
  }
  return {role:resolved.role,adminAccess:resolved.access,assignedAccounts};
}

function getPrimaryAssignedAccount(assignedAccounts = [], fallbackUser = {}) {
  if (Array.isArray(assignedAccounts) && assignedAccounts.length > 0) {
    const first = assignedAccounts[0];

    return {
      assignedAccountId: first.id || "",

      accountId: first.accountId || fallbackUser.accountId || "",

      account: first.account || fallbackUser.account || "",

      departmentId: first.departmentId || fallbackUser.gy_dept_id || "",

      department: first.department || fallbackUser.department || "",
    };
  }

  return {
    assignedAccountId: "",

    accountId: fallbackUser.accountId || fallbackUser.gy_acc_id || "",

    account: fallbackUser.account || "",

    departmentId: fallbackUser.gy_dept_id || "",

    department: fallbackUser.department || "",
  };
}

function signEmployeeToken(
  user,
  adminAccess = null,
  resolvedRole = "employee",
  accessibleInterfaces = [],
) {
  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is missing in .env");
  }

  return jwt.sign(
    {
      id: user.gy_user_id,

      username: user.gy_user_code,

      gy_emp_id: user.gy_emp_id || null,

      role: resolvedRole || "employee",

      deptId: user.gy_dept_id || null,

      accountId: user.accountId || null,

      account: user.account || null,

      tokenType: "employee",

      adminAccess,

      accessibleInterfaces,
    },

    process.env.JWT_SECRET,

    {
      expiresIn: process.env.JWT_EXPIRES_IN || "1h",
    },
  );
}

function signAdminToken(
  user,
  resolvedRole,
  adminAccess,
  assignedAccounts = [],
  accessibleInterfaces = [],
) {
  if (!process.env.JWT_ADMIN_SECRET) {
    throw new Error("JWT_ADMIN_SECRET is missing in .env");
  }

  const primaryAssignedAccount = getPrimaryAssignedAccount(
    assignedAccounts,
    user,
  );

  const assignedAccountIds = getAssignedAccountIds(assignedAccounts);

  return jwt.sign(
    {
      id: user.gy_user_id,

      username: user.gy_user_code,

      gy_emp_id: user.gy_emp_id || null,

      role: resolvedRole,

      deptId: primaryAssignedAccount.departmentId || null,

      accountId: primaryAssignedAccount.accountId || null,

      account: primaryAssignedAccount.account || null,

      assignedAccountIds,

      accessibleInterfaces,

      tokenType: "admin",

      adminAccess,
    },

    process.env.JWT_ADMIN_SECRET,

    {
      expiresIn: process.env.JWT_ADMIN_EXPIRES_IN || "1h",
    },
  );
}

// Shapes database user rows into the auth user object saved by the frontend.
function buildUserResponse({
  user,
  role = "employee",
  tokenType = "employee",
  adminAccess = null,
  assignedAccounts = [],
  benefits = {},
  accessibleInterfaces = [],
  authorizationSource = "DEFAULT_EMPLOYEE",
}) {
  const primaryAssignedAccount = getPrimaryAssignedAccount(
    assignedAccounts,
    user,
  );

  return {
    gy_emp_id: user.gy_emp_id || "",

    sibs_id: user.gy_user_code || user.gy_emp_code || "",

    firstName: user.gy_emp_fname || "",

    middleName: user.gy_emp_mname || "",

    lastName: user.gy_emp_lname || "",

    name: [user.gy_emp_fname, user.gy_emp_mname, user.gy_emp_lname].filter(Boolean).join(" ").trim() || user.gy_full_name || user.gy_emp_fullname || "",

    fullName: [user.gy_emp_fname, user.gy_emp_mname, user.gy_emp_lname].filter(Boolean).join(" ").trim() || user.gy_full_name || user.gy_emp_fullname || "",

    email: user.gy_emp_email || "",

    accountId: primaryAssignedAccount.accountId || "",

    account: primaryAssignedAccount.account || "",

    departmentId: primaryAssignedAccount.departmentId || "",

    department: primaryAssignedAccount.department || "",

    assignedAccountId: primaryAssignedAccount.assignedAccountId || "",

    assignedAccounts,

    accessibleInterfaces,

    birthdate: user.gy_dob || "",

    gender: user.gy_gender || "",

    civilStatus: user.gy_civilstatus || "",

    homeAddress: user.gy_home_address || "",

    hireDate: user.gy_emp_hiredate || "",

    contactNum: user.gy_contact_num || "",

    sss: benefits.sss || "",

    phic: benefits.phic || "",

    hdmf: benefits.hdmf || "",

    tin: benefits.tin || "",

    role,
    tokenType,
    adminAccess,
    authorizationSource,

    dashboard: getDashboardPath(adminAccess),

    redirectTo: getDashboardPath(adminAccess),
  };
}

/* ================================
   EMPLOYEE LOGIN
================================ */
router.post("/login", async (req, res) => {
  const started=performance.now(), timings={};
  const mark=(stage,from)=>{timings[stage]=Math.round(performance.now()-from);};
  try {
    const { sibsId, password } = req.body;

    if (!sibsId || !password) {
      return res.status(400).json({
        success: false,
        message: "Missing credentials.",
        code: "MISSING_CREDENTIALS",
      });
    }

    const credentialsStarted=performance.now();
    const [rows] = await kronosDb.query(
      `SELECT u.gy_user_id,u.gy_user_code,u.gy_password FROM ${kronosTables.user} u WHERE (TRIM(u.gy_user_code)=TRIM(?) OR TRIM(u.gy_username)=TRIM(?)) LIMIT 2`,
      [sibsId, sibsId],
    );

    mark("credentialLookupMs",credentialsStarted);
    if (rows.length !== 1) {
      return res.status(401).json({
        success: false,

        message: "Invalid credentials.",

        code: "USER_NOT_FOUND_OR_INACTIVE",
      });
    }

    const user = rows[0];

    const passwordStarted=performance.now();
    const encryptedPassword = encryptPass(password);

    const stored = Buffer.from(String(user.gy_password || ""));

    const computed = Buffer.from(encryptedPassword);

    const passwordMatched =
      stored.length === computed.length &&
      crypto.timingSafeEqual(stored, computed);

    mark("passwordCheckMs",passwordStarted);
    if (!passwordMatched) {
      return res.status(401).json({
        success: false,

        message: "Invalid credentials.",

        code: "PASSWORD_MISMATCH",
      });
    }

    const authorizationStarted=performance.now();
    const [{authorization,assignedAccounts},accessibleInterfaces]=await Promise.all([
      resolveLoginAccess(user,{onTiming:(stage,ms)=>{timings[stage]=ms;}}),
      (async()=>{const started=performance.now();try{return await loadAccessibleInterfaces(user.gy_user_code);}finally{mark("interfacesMs",started);}})(),
    ]);
    mark("authorizationAndInterfacesMs",authorizationStarted);
    const tokenStarted=performance.now();
    const {access:adminAccess,role:resolvedRole}=authorization;

    const isAdmin = [7, 6, 5, 8, 9, 10, 11].includes(
      Number(adminAccess || 0)
    );

    const token = isAdmin
      ? signAdminToken(user, resolvedRole, adminAccess, assignedAccounts, accessibleInterfaces)
      : signEmployeeToken(user, adminAccess, resolvedRole, accessibleInterfaces);

    const cookieName = isAdmin ? "admin_token" : "token";

    const expiresIn = isAdmin
      ? process.env.JWT_ADMIN_EXPIRES_IN || "1h"
      : process.env.JWT_EXPIRES_IN || "1h";

    const tokenMetadata = getTokenMetadata(token);
    mark("tokenMs",tokenStarted);

    res.clearCookie("token", buildCookieOptions());

    res.clearCookie("admin_token", buildCookieOptions());

    res.cookie(cookieName, token, {
      ...buildCookieOptions(),

      maxAge: getMaxAgeFromExpiresIn(expiresIn),
    });

    return res.status(200).json({
      success: true,

      message: "Login successful.",

      code: "",

      ...tokenMetadata,

      user: buildUserResponse({
        user,

        role: resolvedRole,

        tokenType: isAdmin ? "admin" : "employee",

        adminAccess,

        assignedAccounts,

        accessibleInterfaces,
        authorizationSource:authorization.source,
      }),
    });
  } catch (error) {
    return sendAuthorizationError(res,error);
  } finally {
    if(process.env.PMS_AUTH_TIMINGS==='1') console.info("PMS login timing",{...timings,totalMs:Math.round(performance.now()-started),status:res.statusCode});
  }
});

/* ================================
   ADMIN LOGIN
================================ */
router.post("/admin-login", authMiddleware, async (req, res) => {
  try {
    const { password } = req.body;

    const sibsId = req.user?.username;

    if (!sibsId || !password) {
      return res.status(400).json({
        success: false,

        message: "Missing credentials",
      });
    }

    const [rows] = await kronosDb.query(
      `SELECT u.gy_user_id,u.gy_user_code,u.gy_password FROM ${kronosTables.user} u WHERE TRIM(u.gy_user_code)=TRIM(?) LIMIT 2`,
      [sibsId],
    );

    const user = rows[0];

    if (rows.length !== 1 || !user) {
      return res.status(200).json({
        success: false,

        message: "Login failed. Please check your credentials.",

        code: "INVALID_ADMIN_CREDENTIALS",
      });
    }

    const encryptedPass = encryptPass(password);

    if (user.gy_password !== encryptedPass) {
      return res.status(200).json({
        success: false,

        message: "Login failed. Please check your credentials.",

        code: "INVALID_ADMIN_PASSWORD",
      });
    }

    if(String(user.gy_user_id)!==String(req.user.id)||safeString(user.gy_user_code)!==safeString(req.user.username)) throw authorizationError('IDENTITY_UNVERIFIED',401);
    const [{authorization,assignedAccounts},accessibleInterfaces]=await Promise.all([
      resolveLoginAccess(user,{assignedOnly:true}),loadAccessibleInterfaces(user.gy_user_code),
    ]);
    const {access:adminAccess,role:resolvedRole}=authorization;

    if (Number(adminAccess || 0) !== 7 || resolvedRole !== "admin") {
      return res.status(403).json({
        success: false,

        message: "No assigned admin access found",

        code: "NO_ASSIGNED_ADMIN_ACCESS",
      });
    }

    const adminToken = signAdminToken(
      user,
      resolvedRole,
      adminAccess,
      assignedAccounts,
      accessibleInterfaces,
    );

    const tokenMetadata = getTokenMetadata(adminToken);

    res.clearCookie("token", buildCookieOptions());

    res.clearCookie("admin_token", buildCookieOptions());

    res.cookie("admin_token", adminToken, {
      ...buildCookieOptions(),

      maxAge: getMaxAgeFromExpiresIn(process.env.JWT_ADMIN_EXPIRES_IN || "1h"),
    });

    return res.json({
      success: true,

      message: "Admin login successful",

      ...tokenMetadata,

      user: buildUserResponse({
        user,

        role: resolvedRole,

        tokenType: "admin",

        adminAccess,

        assignedAccounts,

        accessibleInterfaces,
        authorizationSource:authorization.source,
      }),
    });
  } catch (error) {
    return sendAuthorizationError(res,error);
  }
});

/* ================================
   SWITCH BACK TO EMPLOYEE
================================ */
router.post("/switch-to-employee", authMiddleware, async (req, res) => {
  try {
    const sibsId = req.user?.username;

    if (!sibsId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const identity=req.pmsIdentity||await loadCurrentIdentity(req.user);
    const user=identityUser(identity);

    const employeeToken = signEmployeeToken(user);

    const tokenMetadata = getTokenMetadata(employeeToken);

    res.clearCookie("admin_token", buildCookieOptions());

    res.clearCookie("token", buildCookieOptions());

    res.cookie("token", employeeToken, {
      ...buildCookieOptions(),

      maxAge: getMaxAgeFromExpiresIn(process.env.JWT_EXPIRES_IN || "1h"),
    });

    return res.json({
      success: true,

      message: "Switched to employee successfully",

      ...tokenMetadata,

      user: buildUserResponse({
        user,

        role: "employee",

        tokenType: "employee",

        adminAccess: null,

        assignedAccounts: [],
      }),
    });
  } catch (error) {
    return sendAuthorizationError(res,error);
  }
});

/* ================================
   CURRENT USER
================================ */
router.get("/me", authMiddleware, async (req, res) => {
  try {
    const empCode = String(req.user?.username || "").trim();

    if (!empCode) {
      return res.status(401).json({
        success: false,

        message: "Unauthorized",
      });
    }

    const identity=req.pmsIdentity||await loadCurrentIdentity(req.user);

    const currentUser=identityUser(identity);
    const {role,adminAccess,assignedAccounts}=await getSessionAccess(req,currentUser);
    const accessibleInterfaces=await loadAccessibleInterfaces(identity.employeeCode);

    const tokenMetadata = getRequestTokenMetadata(req);

    return res.json({
      success: true,

      ...tokenMetadata,

      user: buildUserResponse({
        user: currentUser,
        role,

        tokenType: req.user.tokenType || "employee",

        adminAccess,

        assignedAccounts,

        accessibleInterfaces,
        authorizationSource:req.user.tokenType==='admin'?req.pmsAuthorization.source:'DEFAULT_EMPLOYEE',
      }),
    });
  } catch (error) {
    return sendAuthorizationError(res,error);
  }
});

/* ================================
   LOGOUT
================================ */
router.post("/logout", (req, res) => {
  const cookieOptions = buildCookieOptions();

  res.clearCookie("token", cookieOptions);

  res.clearCookie("admin_token", cookieOptions);

  return res.status(200).json({
    success: true,

    message: "Logged out successfully",
  });
});

/* ================================
   REFRESH SESSION
================================ */
router.post("/refresh", authMiddleware, async (req, res) => {
  try {
    const isAdmin=req.user.tokenType==='admin';
    const identity=req.pmsIdentity||await loadCurrentIdentity(req.user);
    const user=identityUser(identity);
    const {role,adminAccess,assignedAccounts}=await getSessionAccess(req,user);
    const accessibleInterfaces=await loadAccessibleInterfaces(identity.employeeCode);
    const expiresIn=isAdmin ? process.env.JWT_ADMIN_EXPIRES_IN || '1h' : process.env.JWT_EXPIRES_IN || '1h';
    const token=isAdmin ? signAdminToken(user,role,adminAccess,assignedAccounts,accessibleInterfaces) : signEmployeeToken(user,null,'employee',accessibleInterfaces);

    const tokenMetadata = getTokenMetadata(token);

    const cookieName = isAdmin ? "admin_token" : "token";

    res.clearCookie("token", buildCookieOptions());

    res.clearCookie("admin_token", buildCookieOptions());

    res.cookie(cookieName, token, {
      ...buildCookieOptions(),

      maxAge: getMaxAgeFromExpiresIn(expiresIn),
    });

    return res.status(200).json({
      success: true,

      message: "Session refreshed",

      ...tokenMetadata,

      tokenType: isAdmin ? "admin" : "employee",
    });
  } catch (error) {
    return sendAuthorizationError(res,error);
  }
});

export default router;
