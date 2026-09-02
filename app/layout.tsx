import type { Metadata } from "next";
import "./globals.css";
import "./readability.css";

export const metadata: Metadata = {
  title: "Verico — Put computing power to good work",
  description:
    "A marketplace for AI capacity secured by Verico's Proof of Meaningful Compute, where organizations find flexible power and hardware owners earn by sharing it.",
  other: {
    "codex-preview": "development",
    "verico-protocol": "pomc-v0.2",
  },
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
