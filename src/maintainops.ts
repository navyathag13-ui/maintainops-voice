// Thin typed client for the MaintainOps REST API. Only the endpoints the
// voice agent needs: list equipment, list parts, create a maintenance log.

export interface Equipment {
  id: number;
  name: string;
  type: string;
  location: string;
  current_location: string;
  status: string;
  is_overdue: boolean;
}

export interface Part {
  id: number;
  name: string;
  sku: string;
  quantity_on_hand: number;
  reorder_threshold: number;
}

export interface Employee {
  id: number;
  name: string;
  role: string;
  active: boolean;
}

export interface MaintenanceLogCreate {
  equipment_id: number;
  description: string;
  parts_used: { part_id: number; quantity: number }[];
  // Structured copies for backends that have real fields for them (Odoo).
  // MaintainOps has neither, so they're also written into `description`.
  duration_minutes?: number;
  technician_id?: number | null;
}

export interface MaintenanceLogRead {
  id: number;
  equipment_id: number;
  performed_at: string;
  description: string;
  parts_used: { part_id: number; quantity: number; part_name?: string | null }[];
}

export interface Shortfall {
  part_id: number;
  requested: number;
  available: number;
}

// MaintainOps returns JSON errors with `detail`; insufficient stock (400)
// also carries a `shortfalls` array.
export type CreateLogResult =
  | { ok: true; log: MaintenanceLogRead }
  | { ok: false; status: number; detail: string; shortfalls?: Shortfall[] };

// What the agent needs from a maintenance system. MaintainOpsClient and
// OdooBackend (src/odoo.ts) both implement it.
export interface MaintenanceBackend {
  listEquipment(): Promise<Equipment[]>;
  listParts(): Promise<Part[]>;
  listEmployees(): Promise<Employee[]>;
  createMaintenanceLog(body: MaintenanceLogCreate): Promise<CreateLogResult>;
}

export interface MaintainOpsCredentials {
  username: string;
  password: string;
}

// Signs in through MaintainOps' OAuth2 password flow and sends the bearer
// token on every call. The voice agent uses a technician account: it can log
// maintenance but the API itself refuses anything an admin would do.
export class MaintainOpsClient implements MaintenanceBackend {
  private token: string | null = null;

  constructor(
    private baseUrl: string,
    private credentials: MaintainOpsCredentials | null = null,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private async signIn(): Promise<string> {
    if (!this.credentials) throw new Error("MaintainOps needs MAINTAINOPS_USER and MAINTAINOPS_PASSWORD");
    const res = await this.fetchImpl(`${this.baseUrl}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: this.credentials.username, password: this.credentials.password }).toString(),
    });
    if (!res.ok) throw new Error(`MaintainOps sign-in failed: ${res.status}`);
    this.token = ((await res.json()) as { access_token: string }).access_token;
    return this.token;
  }

  // One retry with a fresh token covers an expired one; a second 401 is real.
  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    const call = (token: string) =>
      this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      });
    const res = await call(this.token ?? (await this.signIn()));
    return res.status === 401 ? call(await this.signIn()) : res;
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await this.send(path);
    if (!res.ok) throw new Error(`MaintainOps GET ${path} failed: ${res.status}`);
    return (await res.json()) as T;
  }

  listEquipment() {
    return this.getJson<Equipment[]>("/equipment");
  }

  listParts() {
    return this.getJson<Part[]>("/parts");
  }

  listEmployees() {
    return this.getJson<Employee[]>("/employees");
  }

  async createMaintenanceLog(body: MaintenanceLogCreate): Promise<CreateLogResult> {
    const res = await this.send("/maintenance-logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ equipment_id: body.equipment_id, description: body.description, parts_used: body.parts_used }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 201) return { ok: true, log: data as unknown as MaintenanceLogRead };
    const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail ?? data);
    return {
      ok: false,
      status: res.status,
      detail,
      shortfalls: Array.isArray(data.shortfalls) ? (data.shortfalls as Shortfall[]) : undefined,
    };
  }
}
