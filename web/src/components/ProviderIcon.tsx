import type { Provider } from '@/lib/types';
import { providerIcon } from '@/lib/providers';

export function ProviderIcon({ provider, className }: { provider: Provider; className?: string }) {
  return (
    <img src={providerIcon[provider]} alt="" aria-hidden="true" data-provider-icon={provider}
      className={className} width={18} height={18} draggable={false} />
  );
}
