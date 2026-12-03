import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

export const metadata: Metadata = {
  title: "Am I Blocked? — Free Instagram Block Checker",
  description:
    "Find out if someone blocked you on Instagram. Type any username to instantly view the account's public profile and check whether it is still visible — no login, 100% free.",
  keywords: [
    "am i blocked",
    "instagram block checker",
    "who blocked me on instagram",
    "instagram profile viewer",
    "blocked on instagram",
    "instagram block detection",
  ],
  authors: [{ name: "Am I Blocked?" }],
  icons: {
    icon: "/favicon.svg",
  },
  openGraph: {
    title: "Am I Blocked? — Instagram Block Checker",
    description:
      "Type a username, see the profile, and find out whether someone blocked you on Instagram. Free and no login required.",
    siteName: "Am I Blocked?",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Am I Blocked? — Instagram Block Checker",
    description:
      "Type a username, see the profile, and find out whether someone blocked you on Instagram.",
  },
};

export const viewport: Viewport = {
  themeColor: "#ffd1e3",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Dela+Gothic+One&family=Zen+Kaku+Gothic+New:wght@400;500;700;900&display=swap"
        />
      </head>
      <body className="antialiased bg-background text-foreground font-sans">
        {children}
        <Toaster />
      </body>
    </html>
  );
}
