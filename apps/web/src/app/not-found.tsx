import Link from "next/link";
import { Wordmark } from "@/components/Wordmark";

export default function NotFound() {
  return <main className="wrap document"><Wordmark/><h1>Page not found</h1>
    <p>Check the address or return to your overview.</p>
    <Link className="btn btn-primary" href="/">Go home</Link>
  </main>;
}
