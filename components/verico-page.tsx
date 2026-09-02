import { VericoPlatform, type Area } from "./verico-platform";

export async function VericoPage({ area }: { area: Area }) {
  return <VericoPlatform area={area} />;
}
