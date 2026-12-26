import { loadCatalogue } from '@tomato/db';
import type { Metadata } from 'next';
import { PolicyForm } from '@/components/policy-form.tsx';
import { requireUser } from '@/lib/auth.ts';
import { db } from '@/lib/clients.ts';

export const metadata: Metadata = { title: 'New policy' };

export default async function NewPolicyPage() {
  const { role } = await requireUser();
  const models = (await loadCatalogue(db())).policyModels.map((m) => ({ id: m.id, provider: m.provider }));
  return (
    <>
      <div className="head">
        <h1>New policy</h1>
      </div>
      <PolicyForm policy={null} models={models} role={role} />
    </>
  );
}
