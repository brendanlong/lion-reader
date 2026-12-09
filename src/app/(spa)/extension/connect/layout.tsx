import { TRPCProvider } from "@/lib/trpc/provider";

export default function ExtensionConnectLayout({ children }: { children: React.ReactNode }) {
  return <TRPCProvider>{children}</TRPCProvider>;
}
