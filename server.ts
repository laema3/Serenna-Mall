import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const db = new Database("database.db");

// Session signing secret (process.env with cryptographically random in-memory fallback)
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

type UserRole = "admin" | "standard" | "viewer";

interface AuthenticatedUser {
  id: string;
  username: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(":")) {
    return false;
  }
  const [salt, keyHex] = storedHash.split(":");
  if (!salt || !keyHex) return false;
  const derivedBuffer = crypto.scryptSync(password, salt, 64);
  const keyBuffer = Buffer.from(keyHex, "hex");
  if (derivedBuffer.length !== keyBuffer.length) return false;
  return crypto.timingSafeEqual(derivedBuffer, keyBuffer);
}

function isRestrictedUsername(username: string): boolean {
  const lower = (username || "").toLowerCase();
  return (
    lower.includes("sérgio") ||
    lower.includes("sergio") ||
    lower.includes("semarg") ||
    lower.includes("hwlnld")
  );
}

function resolveEffectiveRole(username: string, role: string, id?: string): UserRole {
  if (isRestrictedUsername(username) || id === "hwlnldnofweyg3zillhp") {
    return "viewer";
  }
  if (role === "admin" || role === "standard" || role === "viewer") {
    return role;
  }
  return "standard";
}

function signToken(user: AuthenticatedUser): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      username: user.username,
      role: user.role,
      exp: Date.now() + TOKEN_TTL_MS,
    })
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function verifyToken(token: string): { sub: string; username: string; role: UserRole; exp: number } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expectedSig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("base64url");
  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!decoded || typeof decoded.sub !== "string" || typeof decoded.exp !== "number") {
      return null;
    }
    if (decoded.exp < Date.now()) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

// Initialize database
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    date TEXT,
    dueDate TEXT,
    invoiceNumber TEXT,
    supplier TEXT,
    amount REAL,
    installment TEXT
  );

  CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE,
    contact TEXT,
    email TEXT,
    category TEXT
  );

  CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE,
    contact TEXT,
    email TEXT,
    project TEXT
  );

  CREATE TABLE IF NOT EXISTS cost_centers (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE,
    budget REAL
  );

  CREATE TABLE IF NOT EXISTS saved_reports (
    id TEXT PRIMARY KEY,
    name TEXT,
    filterStart TEXT,
    filterEnd TEXT,
    filterSupplier TEXT
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE,
    password TEXT,
    role TEXT DEFAULT 'standard'
  );

  INSERT OR IGNORE INTO settings (key, value) VALUES ('initialBalance', '10000000');
`);

// Ensure legacy columns if needed
const usersColumns = db.prepare("PRAGMA table_info(users)").all() as any[];
if (!usersColumns.find((col) => col.name === "role")) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'standard'");
}

// Remove legacy unhashed default admin account if still present
db.prepare("DELETE FROM users WHERE id = '1' AND username = 'admin' AND password NOT LIKE '%:%'").run();

// Seed requested local users with salted scrypt password hashes
const SEEDED_LOCAL_USERS: Array<{ id: string; username: string; passwordHash: string; role: UserRole }> = [
  {
    id: "local-viviane",
    username: "viviane@serennamall.com",
    passwordHash:
      "0c721bae5dcdb2b514301349ec2393af:9c567127a7e9274fcfa70054ffff3c8a1251ce3fda876ad3b9c9018636fa471135a5ebae8ebf522488f8b0ccf6130e08096d6ffe82f227d0ee3471974465c4f6",
    role: "admin",
  },
  {
    id: "local-lazaro",
    username: "lazaro@serennamall.com",
    passwordHash:
      "56502186a214b5adca96282411ea17f4:17206174fcccafa39632243f51590944bfcd8702038174c27db60fb2504e750b7eea902b780506f43bdeae719e4724f49742c29e9482f73a564f5ebbc6ad6922",
    role: "admin",
  },
];

const seedUserStmt = db.prepare(
  "INSERT OR IGNORE INTO users (id, username, password, role) VALUES (?, ?, ?, ?)"
);
for (const u of SEEDED_LOCAL_USERS) {
  seedUserStmt.run(u.id, u.username, u.passwordHash, u.role);
}

// Auth middleware
function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, message: "Autenticação necessária." });
  }
  const token = authHeader.slice(7).trim();
  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(401).json({ success: false, message: "Sessão expirada ou inválida. Faça login novamente." });
  }
  const dbUser = db
    .prepare("SELECT id, username, role FROM users WHERE id = ?")
    .get(decoded.sub) as { id: string; username: string; role: string } | undefined;
  if (!dbUser) {
    return res.status(401).json({ success: false, message: "Usuário não encontrado." });
  }
  req.user = {
    id: dbUser.id,
    username: dbUser.username,
    role: resolveEffectiveRole(dbUser.username, dbUser.role, dbUser.id),
  };
  next();
}

function requireWriter(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Autenticação necessária." });
  }
  if (req.user.role === "viewer") {
    return res.status(403).json({
      success: false,
      message: "Apenas visualização. Operação não permitida.",
    });
  }
  next();
}

function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Autenticação necessária." });
  }
  if (req.user.role !== "admin") {
    return res.status(403).json({
      success: false,
      message: "Acesso restrito a administradores.",
    });
  }
  next();
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Auth Routes
  app.post("/api/login", (req, res) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!username || !password) {
        return res.status(400).json({ success: false, message: "Informe usuário e senha." });
      }

      const row = db
        .prepare("SELECT id, username, password, role FROM users WHERE lower(username) = lower(?)")
        .get(username) as { id: string; username: string; password: string; role: string } | undefined;

      if (!row || !verifyPassword(password, row.password)) {
        return res.status(401).json({ success: false, message: "Usuário ou senha inválidos." });
      }

      const authUser: AuthenticatedUser = {
        id: row.id,
        username: row.username,
        role: resolveEffectiveRole(row.username, row.role, row.id),
      };

      const token = signToken(authUser);
      res.json({ success: true, token, user: authUser });
    } catch (error: any) {
      console.error("Login error:", error);
      res.status(500).json({ success: false, message: "Erro ao realizar login." });
    }
  });

  app.post("/api/register", (req, res) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!username || username.length > 100) {
        return res.status(400).json({ success: false, message: "Nome de usuário inválido." });
      }
      if (password.length < 4 || password.length > 128) {
        return res.status(400).json({ success: false, message: "A senha deve ter pelo menos 4 caracteres." });
      }

      const existing = db
        .prepare("SELECT id FROM users WHERE lower(username) = lower(?)")
        .get(username);
      if (existing) {
        return res.status(409).json({ success: false, message: "Este nome de usuário já está em uso." });
      }

      const countRow = db.prepare("SELECT COUNT(*) as count FROM users").get() as { count: number };
      const initialRole: UserRole = countRow.count === 0 ? "admin" : "standard";
      const role = resolveEffectiveRole(username, initialRole);
      const id = crypto.randomUUID();
      const hashed = hashPassword(password);

      db.prepare("INSERT INTO users (id, username, password, role) VALUES (?, ?, ?, ?)").run(
        id,
        username,
        hashed,
        role
      );

      const authUser: AuthenticatedUser = { id, username, role };
      const token = signToken(authUser);
      res.status(201).json({ success: true, token, user: authUser });
    } catch (error: any) {
      console.error("Register error:", error);
      res.status(500).json({ success: false, message: "Erro ao criar conta." });
    }
  });

  app.get("/api/me", requireAuth, (req, res) => {
    res.json({ success: true, user: req.user });
  });

  // Protected Data Routes
  app.get("/api/data", requireAuth, (_req, res) => {
    try {
      let initialBalanceRow = db
        .prepare("SELECT value FROM settings WHERE key = 'initialBalance'")
        .get() as { value: string } | undefined;

      if (!initialBalanceRow) {
        db.prepare("INSERT INTO settings (key, value) VALUES ('initialBalance', '10000000')").run();
        initialBalanceRow = { value: "10000000" };
      }

      const expenses = db
        .prepare("SELECT id, date, dueDate, invoiceNumber, supplier, amount, installment FROM expenses")
        .all();
      const suppliers = db.prepare("SELECT id, name, contact, email, category FROM suppliers").all();
      const clients = db.prepare("SELECT id, name, contact, email, project FROM clients").all();
      const costCenters = db.prepare("SELECT id, name, budget FROM cost_centers").all();
      const savedReports = db
        .prepare("SELECT id, name, filterStart, filterEnd, filterSupplier FROM saved_reports")
        .all();

      res.json({
        initialBalance: parseFloat(initialBalanceRow.value) || 0,
        expenses,
        suppliers,
        clients,
        costCenters,
        savedReports,
      });
    } catch (error: any) {
      console.error("Error fetching data:", error);
      res.status(500).json({ success: false, message: "Erro ao carregar dados." });
    }
  });

  app.post("/api/balance", requireAuth, requireWriter, (req, res) => {
    try {
      const { initialBalance } = req.body;
      const numeric = Number(initialBalance);
      if (initialBalance === undefined || initialBalance === null || Number.isNaN(numeric)) {
        return res.status(400).json({ success: false, message: "Valor de saldo inicial inválido." });
      }

      const stmt = db.prepare("UPDATE settings SET value = ? WHERE key = 'initialBalance'");
      const result = stmt.run(numeric.toString());

      if (result.changes === 0) {
        db.prepare("INSERT INTO settings (key, value) VALUES ('initialBalance', ?)").run(numeric.toString());
      }

      res.json({ success: true, initialBalance: numeric });
    } catch (error: any) {
      console.error("Error updating balance:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar saldo inicial." });
    }
  });

  // Expenses Routes
  app.post("/api/expenses", requireAuth, requireWriter, (req, res) => {
    try {
      const expenses = Array.isArray(req.body) ? req.body : [req.body];
      if (expenses.length === 0 || expenses.length > 120) {
        return res.status(400).json({ success: false, message: "Quantidade inválida de lançamentos." });
      }

      const insert = db.prepare(`
        INSERT INTO expenses (id, date, dueDate, invoiceNumber, supplier, amount, installment)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const created: any[] = [];
      const transaction = db.transaction((exps: any[]) => {
        for (const exp of exps) {
          const date = typeof exp?.date === "string" ? exp.date.trim() : "";
          const supplier = typeof exp?.supplier === "string" ? exp.supplier.trim() : "";
          const amount = Number(exp?.amount);
          if (!date || !supplier || Number.isNaN(amount) || amount < 0) {
            throw new Error("Dados do lançamento inválidos.");
          }
          const row = {
            id: typeof exp?.id === "string" && exp.id.trim() ? exp.id.trim() : crypto.randomUUID(),
            date,
            dueDate: typeof exp?.dueDate === "string" ? exp.dueDate.trim() : "",
            invoiceNumber: typeof exp?.invoiceNumber === "string" ? exp.invoiceNumber.trim() : "",
            supplier,
            amount,
            installment: typeof exp?.installment === "string" && exp.installment.trim() ? exp.installment.trim() : null,
          };
          insert.run(
            row.id,
            row.date,
            row.dueDate,
            row.invoiceNumber,
            row.supplier,
            row.amount,
            row.installment
          );
          created.push(row);
        }
      });

      transaction(expenses);
      res.status(201).json({ success: true, expenses: created });
    } catch (error: any) {
      console.error("Error adding expenses:", error);
      res.status(400).json({ success: false, message: error.message || "Erro ao adicionar lançamento." });
    }
  });

  app.put("/api/expenses/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      const date = typeof req.body?.date === "string" ? req.body.date.trim() : "";
      const dueDate = typeof req.body?.dueDate === "string" ? req.body.dueDate.trim() : "";
      const invoiceNumber = typeof req.body?.invoiceNumber === "string" ? req.body.invoiceNumber.trim() : "";
      const supplier = typeof req.body?.supplier === "string" ? req.body.supplier.trim() : "";
      const amount = Number(req.body?.amount);

      if (!date || !supplier || Number.isNaN(amount) || amount < 0) {
        return res.status(400).json({ success: false, message: "Dados do lançamento inválidos." });
      }

      const result = db
        .prepare(
          `UPDATE expenses SET date = ?, dueDate = ?, invoiceNumber = ?, supplier = ?, amount = ? WHERE id = ?`
        )
        .run(date, dueDate, invoiceNumber, supplier, amount, id);

      if (result.changes === 0) {
        return res.status(404).json({ success: false, message: "Lançamento não encontrado." });
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error updating expense:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar lançamento." });
    }
  });

  app.delete("/api/expenses/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      db.prepare("DELETE FROM expenses WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting expense:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir lançamento." });
    }
  });

  // Suppliers Routes
  app.post("/api/suppliers", requireAuth, requireWriter, (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return res.status(400).json({ success: false, message: "Nome do fornecedor é obrigatório." });
      }
      const supplier = {
        id: crypto.randomUUID(),
        name,
        contact: typeof req.body?.contact === "string" ? req.body.contact.trim() : "",
        email: typeof req.body?.email === "string" ? req.body.email.trim() : "",
        category: typeof req.body?.category === "string" ? req.body.category.trim() : "",
      };
      db.prepare(
        "INSERT INTO suppliers (id, name, contact, email, category) VALUES (?, ?, ?, ?, ?)"
      ).run(supplier.id, supplier.name, supplier.contact, supplier.email, supplier.category);
      res.status(201).json({ success: true, supplier });
    } catch (error: any) {
      console.error("Error adding supplier:", error);
      const isUnique = String(error?.message || "").includes("UNIQUE");
      res.status(isUnique ? 409 : 500).json({
        success: false,
        message: isUnique ? "Já existe um fornecedor com este nome." : "Erro ao cadastrar fornecedor.",
      });
    }
  });

  app.put("/api/suppliers/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return res.status(400).json({ success: false, message: "Nome do fornecedor é obrigatório." });
      }
      const contact = typeof req.body?.contact === "string" ? req.body.contact.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
      const category = typeof req.body?.category === "string" ? req.body.category.trim() : "";

      db.prepare(
        "UPDATE suppliers SET name = ?, contact = ?, email = ?, category = ? WHERE id = ?"
      ).run(name, contact, email, category, id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error updating supplier:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar fornecedor." });
    }
  });

  app.delete("/api/suppliers/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      const supplier = db.prepare("SELECT name FROM suppliers WHERE id = ?").get(id) as { name: string } | undefined;
      if (supplier) {
        const linked = db.prepare("SELECT COUNT(*) as count FROM expenses WHERE supplier = ?").get(supplier.name) as { count: number };
        if (linked.count > 0) {
          return res.status(400).json({
            success: false,
            message: "Não é possível excluir: este fornecedor possui lançamentos vinculados.",
          });
        }
      }
      db.prepare("DELETE FROM suppliers WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting supplier:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir fornecedor." });
    }
  });

  // Clients Routes
  app.post("/api/clients", requireAuth, requireWriter, (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return res.status(400).json({ success: false, message: "Nome do cliente é obrigatório." });
      }
      const client = {
        id: crypto.randomUUID(),
        name,
        contact: typeof req.body?.contact === "string" ? req.body.contact.trim() : "",
        email: typeof req.body?.email === "string" ? req.body.email.trim() : "",
        project: typeof req.body?.project === "string" ? req.body.project.trim() : "",
      };
      db.prepare(
        "INSERT INTO clients (id, name, contact, email, project) VALUES (?, ?, ?, ?, ?)"
      ).run(client.id, client.name, client.contact, client.email, client.project);
      res.status(201).json({ success: true, client });
    } catch (error: any) {
      console.error("Error adding client:", error);
      const isUnique = String(error?.message || "").includes("UNIQUE");
      res.status(isUnique ? 409 : 500).json({
        success: false,
        message: isUnique ? "Já existe um cliente com este nome." : "Erro ao cadastrar cliente.",
      });
    }
  });

  app.put("/api/clients/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return res.status(400).json({ success: false, message: "Nome do cliente é obrigatório." });
      }
      const contact = typeof req.body?.contact === "string" ? req.body.contact.trim() : "";
      const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
      const project = typeof req.body?.project === "string" ? req.body.project.trim() : "";

      db.prepare(
        "UPDATE clients SET name = ?, contact = ?, email = ?, project = ? WHERE id = ?"
      ).run(name, contact, email, project, id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error updating client:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar cliente." });
    }
  });

  app.delete("/api/clients/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      db.prepare("DELETE FROM clients WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting client:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir cliente." });
    }
  });

  // Cost Centers Routes
  app.post("/api/cost-centers", requireAuth, requireWriter, (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const budget = Number(req.body?.budget || 0);
      if (!name || Number.isNaN(budget) || budget < 0) {
        return res.status(400).json({ success: false, message: "Dados do centro de custo inválidos." });
      }
      const costCenter = { id: crypto.randomUUID(), name, budget };
      db.prepare("INSERT INTO cost_centers (id, name, budget) VALUES (?, ?, ?)").run(
        costCenter.id,
        costCenter.name,
        costCenter.budget
      );
      res.status(201).json({ success: true, costCenter });
    } catch (error: any) {
      console.error("Error adding cost center:", error);
      const isUnique = String(error?.message || "").includes("UNIQUE");
      res.status(isUnique ? 409 : 500).json({
        success: false,
        message: isUnique ? "Já existe um centro de custo com este nome." : "Erro ao cadastrar centro de custo.",
      });
    }
  });

  app.put("/api/cost-centers/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const budget = Number(req.body?.budget || 0);
      if (!name || Number.isNaN(budget) || budget < 0) {
        return res.status(400).json({ success: false, message: "Dados do centro de custo inválidos." });
      }
      db.prepare("UPDATE cost_centers SET name = ?, budget = ? WHERE id = ?").run(name, budget, id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error updating cost center:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar centro de custo." });
    }
  });

  app.delete("/api/cost-centers/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      db.prepare("DELETE FROM cost_centers WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting cost center:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir centro de custo." });
    }
  });

  // Saved Reports Routes
  app.post("/api/saved-reports", requireAuth, requireWriter, (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return res.status(400).json({ success: false, message: "Nome do relatório é obrigatório." });
      }
      const report = {
        id: crypto.randomUUID(),
        name,
        filterStart: typeof req.body?.filterStart === "string" ? req.body.filterStart : "",
        filterEnd: typeof req.body?.filterEnd === "string" ? req.body.filterEnd : "",
        filterSupplier: typeof req.body?.filterSupplier === "string" ? req.body.filterSupplier : "",
      };
      db.prepare(
        "INSERT INTO saved_reports (id, name, filterStart, filterEnd, filterSupplier) VALUES (?, ?, ?, ?, ?)"
      ).run(report.id, report.name, report.filterStart, report.filterEnd, report.filterSupplier);
      res.status(201).json({ success: true, report });
    } catch (error: any) {
      console.error("Error adding saved report:", error);
      res.status(500).json({ success: false, message: "Erro ao salvar modelo de relatório." });
    }
  });

  app.delete("/api/saved-reports/:id", requireAuth, requireWriter, (req, res) => {
    try {
      const { id } = req.params;
      db.prepare("DELETE FROM saved_reports WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting saved report:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir relatório salvo." });
    }
  });

  // User Management Routes
  app.get("/api/users", requireAuth, (req, res) => {
    try {
      if (req.user?.role !== "admin" && req.user?.role !== "viewer") {
        return res.status(403).json({ success: false, message: "Permissão insuficiente." });
      }
      const users = db.prepare("SELECT id, username, role FROM users").all();
      res.json(users);
    } catch (error: any) {
      console.error("Error fetching users:", error);
      res.status(500).json({ success: false, message: "Erro ao carregar usuários." });
    }
  });

  app.post("/api/users", requireAuth, requireAdmin, (req, res) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const requestedRole = typeof req.body?.role === "string" ? req.body.role : "standard";

      if (!username || username.length > 100) {
        return res.status(400).json({ success: false, message: "Nome de usuário inválido." });
      }
      if (password.length < 4 || password.length > 128) {
        return res.status(400).json({ success: false, message: "A senha deve ter pelo menos 4 caracteres." });
      }

      const existing = db
        .prepare("SELECT id FROM users WHERE lower(username) = lower(?)")
        .get(username);
      if (existing) {
        return res.status(409).json({ success: false, message: "Já existe um usuário com este nome." });
      }

      const role = resolveEffectiveRole(username, requestedRole);
      const id = crypto.randomUUID();
      const hashed = hashPassword(password);

      db.prepare("INSERT INTO users (id, username, password, role) VALUES (?, ?, ?, ?)").run(
        id,
        username,
        hashed,
        role
      );
      res.status(201).json({ success: true, user: { id, username, role } });
    } catch (error: any) {
      console.error("Error adding user:", error);
      res.status(500).json({ success: false, message: "Erro ao cadastrar usuário." });
    }
  });

  app.put("/api/users/:id/role", requireAuth, requireAdmin, (req, res) => {
    try {
      const { id } = req.params;
      if (id === req.user?.id) {
        return res.status(400).json({ success: false, message: "Você não pode alterar seu próprio nível de acesso." });
      }
      const target = db.prepare("SELECT id, username FROM users WHERE id = ?").get(id) as
        | { id: string; username: string }
        | undefined;
      if (!target) {
        return res.status(404).json({ success: false, message: "Usuário não encontrado." });
      }
      const requestedRole = typeof req.body?.role === "string" ? req.body.role : "standard";
      const role = resolveEffectiveRole(target.username, requestedRole, target.id);
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
      res.json({ success: true, role });
    } catch (error: any) {
      console.error("Error updating user role:", error);
      res.status(500).json({ success: false, message: "Erro ao atualizar permissão do usuário." });
    }
  });

  app.delete("/api/users/:id", requireAuth, requireAdmin, (req, res) => {
    try {
      const { id } = req.params;
      if (id === req.user?.id) {
        return res.status(400).json({ success: false, message: "Você não pode excluir sua própria conta." });
      }
      db.prepare("DELETE FROM users WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting user:", error);
      res.status(500).json({ success: false, message: "Erro ao excluir usuário." });
    }
  });

  // Vite middleware for development
  console.log("NODE_ENV:", process.env.NODE_ENV);
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  // Global Error Handler
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("Unhandled error:", err);
    res.status(500).json({
      success: false,
      message: err.message || "Internal server error",
      stack: process.env.NODE_ENV === "production" ? undefined : err.stack,
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
