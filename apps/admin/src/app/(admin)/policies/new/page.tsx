import type { Metadata } from 'next';
import { PolicyForm } from '@/components/policy-form.tsx';
import { requireUser } from '@/lib/auth.ts';
import { modelChoices, teamNames } from '@/lib/policies.ts';

export const metadata: Metadata = { title: 'New policy' };

export default async function NewPolicyPage() {
  const { role } = await requireUser();
  const [{ models, later }, teams] = await Promise.all([modelChoices(), teamNames()]);
  return (
    <>
      <div className="head">
        <h1>New policy</h1>
      </div>
      <PolicyForm policy={null} models={models} later={later} teams={teams} role={role} />
    </>
  );
}
