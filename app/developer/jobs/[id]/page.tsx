import { VistaJobDetails } from "@/components/vista-job-details";

export const dynamic = "force-dynamic";

export default async function VistaJobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <VistaJobDetails jobId={id} />;
}
