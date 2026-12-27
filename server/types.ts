export type Role = 'counsellor' | 'lead' | 'manager' | 'frontdesk' | 'owner';
/** Seniority. Someone can manage accounts only of a lower rank than their own. */
export const RANK: Record<Role, number> = { frontdesk: 0, counsellor: 1, lead: 2, manager: 3, owner: 4 };
export const ROLES = Object.keys(RANK) as Role[];
/** Managers and the owner see every student; the owner's view is for oversight and never includes a contact reveal. */
export const seesAll = (role: string) => role === 'manager' || role === 'owner';
export type Channel = 'whatsapp' | 'call' | 'sms' | 'email' | 'chat' | 'video' | 'walkin';
export const CHANNELS: Channel[] = ['whatsapp', 'call', 'sms', 'email', 'chat', 'video', 'walkin'];
export const STAGES = ['New', 'Contacted', 'Counselled', 'Applied', 'Offer', 'Enrolled'];

export type User = {
  id: string; name: string; email: string; role: Role; team: string | null; desk: string | null;
  courses: string; status: string; presence: string; paused_at: number | null; created_at?: number | null;
};
export type Ctx = { ip: string; office: boolean; device: { id: string; label: string } | null; user: User | null };

export type Student = {
  id: string; name: string; course: string | null; intake: string | null; city: string | null; language: string | null;
  best_time: string | null; marks: string | null; stage: string; stage_at: number | null; enrolled_at: number | null;
  owner_id: string | null; source: string | null; campaign: string | null;
  phone_enc: string | null; phone_idx: string | null; phone_mask: string | null;
  email_enc: string | null; email_idx: string | null; email_mask: string | null;
  consent_purpose: string | null; consent_at: number | null; consent_channels: string;
  next_step: string | null; next_due_at: number | null; created_at: number; first_out_at: number | null;
  last_contact_at: number | null; last_channel: string | null;
  waiting_since: number | null; waiting_channel: string | null; waiting_text: string | null;
  college: string | null; college_advised: string | null; fee_quoted: number | null; lost_at: number | null; lost_reason: string | null;
};

export class HttpError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
