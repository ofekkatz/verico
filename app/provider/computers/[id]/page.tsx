import { VistaNodeDetails } from "../../../../components/vista-node-details";

export default async function ProviderComputerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <VistaNodeDetails nodeId={id} />;
}
