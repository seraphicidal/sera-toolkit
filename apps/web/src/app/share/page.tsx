import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ShareRedirect } from '@/components/share-redirect';
import { homeWithUrl, sharedUrl } from '@/lib/share';

export const metadata: Metadata = {
  title: 'Share',
  robots: { index: false, follow: false },
};

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function SharePage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const url = sharedUrl({
    url: firstParam(params.url),
    text: firstParam(params.text),
    title: firstParam(params.title),
  });
  if (url) {
    redirect(homeWithUrl(url));
  }
  return <ShareRedirect />;
}
