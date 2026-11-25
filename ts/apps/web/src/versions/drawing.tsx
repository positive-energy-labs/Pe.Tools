import { scrollBody } from "@pe/web-kernel/route/body";
import "./sidings.css";

export function VersionsDrawing() {
  return scrollBody(
    <figure className="sidings">
      <figcaption>Versions is coming soon.</figcaption>
      <svg
        viewBox="0 0 1180 736"
        role="img"
        aria-label="Sidings branch from the main model. One rejoins the model, one ends, and another is linked to a comparison sheet."
      >
        <g className="sidings-track">
          <path className="sidings-main" d="M45 69V706" />
          <circle cx="45" cy="115" r="5" />
          <circle cx="45" cy="329" r="5" />
          <circle cx="45" cy="578" r="5" />
          <path d="M45 140C45 164 90 145 90 169V219C90 247 45 228 45 254" />
          <path d="M45 273C45 297 90 278 90 302V314M83 314H97" />
          <path d="M45 353C45 377 137 358 137 382V480" />
          <path className="sidings-dashed" d="M137 480C137 506 45 487 45 514" />
          <path className="sidings-current" d="M45 532C45 556 183 537 183 561V691" />
          <path d="M45 606C45 630 86 611 86 635V691" />
        </g>
        <g className="sidings-word">
          <text x="27" y="43">
            Main model
          </text>
          <text x="106" y="213">
            Rejoined
          </text>
          <text x="106" y="311">
            Left
          </text>
          <text x="153" y="404">
            Siding
          </text>
          <text className="sidings-pea" x="200" y="561">
            Pea’s siding
          </text>
          <text x="102" y="648">
            Your siding
          </text>
        </g>

        <g className="sidings-sheet">
          <path d="M314 47H995L1011 63V699H314Z" />
          <path d="M995 47V63H1011" />
          <path
            className="sidings-rule"
            d="M314 119H1011M314 172H1011M314 208H1011M314 244H1011M314 280H1011"
          />
          <rect className="sidings-change" x="315" y="209" width="695" height="34" />
          <path className="sidings-divider" d="M612 142V280M806 142V280" />
          <path
            className="sidings-value"
            d="M350 190H422M646 190H719M840 190H913M350 226H448M646 226H729M840 226H935M350 262H425M646 262H718M840 262H910"
          />
          <g className="sidings-word">
            <text className="sidings-heading" x="343" y="92">
              Comparison
            </text>
            <text x="343" y="151">
              Element
            </text>
            <text x="641" y="151">
              Model
            </text>
            <text x="835" y="151">
              Siding
            </text>
          </g>
        </g>

        <g className="sidings-track sidings-dashed">
          <path d="M137 414H257L314 351" />
          <path d="M183 573H262L314 508" />
        </g>
        <g className="sidings-track">
          <rect x="128" y="413" width="18" height="11" />
          <rect x="174" y="578" width="18" height="11" />
          <rect x="174" y="612" width="18" height="11" />
          <rect x="77" y="663" width="18" height="11" />
        </g>
      </svg>
    </figure>,
  );
}
