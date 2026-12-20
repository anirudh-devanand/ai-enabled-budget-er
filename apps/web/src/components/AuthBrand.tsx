import { MintScene } from "./MintScene";
import { Wordmark } from "./Wordmark";

export function AuthBrand({ headline, lede }: {headline: string; lede: string; footer?: string}) {
  return <section className="auth-brand">
    <Wordmark />
    <div>
      <h2 className="headline">{headline}</h2>
      <p className="lede">{lede}</p>
    </div>
    <div className="auth-mint"><MintScene compact/></div>
  </section>;
}
