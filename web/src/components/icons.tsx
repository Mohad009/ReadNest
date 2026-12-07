// A small set of outline icons in one style (DESIGN.md). They are decorative: the control or text next to them carries the
// accessible name, so every icon is aria-hidden. They draw with currentColor and are not mirrored in right-to-left text.
import type { ReactNode } from 'react';

type IconProps = { className?: string };

function Icon({ children, className = 'size-5' }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      {children}
    </svg>
  );
}

export const BookOpenIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 6.5C10.5 5.2 8.2 4.5 4.5 4.5v13c3.7 0 6 .7 7.5 2 1.5-1.3 3.8-2 7.5-2v-13c-3.700 0-6 .7-7.500 2Z" />
    <path d="M12 6.5v13" />
  </Icon>
);

export const PlusIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);

export const ArrowLeftIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </Icon>
);

export const ClockIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Icon>
);

export const LibraryIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M5 4.5v15M10 4.5v15M14.500 6l4.500 13.500" />
  </Icon>
);

export const AlertIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 4.5 3.500 19h17L12 4.500Z" />
    <path d="M12 10v4M12 16.800v.01" />
  </Icon>
);

export const CheckIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m5 12.500 4.500 4.500L19 7.500" />
  </Icon>
);

export const ArchiveIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4 5h16v4H4zM5 9v10h14V9M10 13h4" />
  </Icon>
);

export const DownloadIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 5v11M7.500 11.500 12 16l4.500-4.500M5 19h14" />
  </Icon>
);

export const UploadIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 16V5M7.500 9.500 12 5l4.500 4.500M5 19h14" />
  </Icon>
);

export const RefreshIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M19 8a7.500 7.500 0 0 0-13.500-1.500M5 4v3.500h3.500M5 16a7.500 7.500 0 0 0 13.500 1.500M19 20v-3.500h-3.500" />
  </Icon>
);

export const ListIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M9 6.500h10M9 12h10M9 17.500h10M5 6.500v.01M5 12v.01M5 17.500v.01" />
  </Icon>
);

/** Two letters of different size: the Appearance (text settings) control. */
export const TextSizeIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M3.500 18 8 6l4.500 12M5 14h6M14 18l3-8 3 8M15 15.500h4" />
  </Icon>
);

/** A turn back to where one came from (Back to where you were). */
export const ReturnIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M9 14 4 9l5-5M4 9h10.500a5.500 5.500 0 0 1 0 11H11" />
  </Icon>
);

export const ChevronLeftIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m14.500 6-6 6 6 6" />
  </Icon>
);

export const ChevronRightIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m9.500 6 6 6-6 6" />
  </Icon>
);

export const CloseIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Icon>
);

export const ZoomInIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="m15 15 5 5M8 10.5h5M10.5 8v5" />
  </Icon>
);

export const ZoomOutIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="m15 15 5 5M8 10.5h5" />
  </Icon>
);

export const FitWidthIcon = (props: IconProps) => (
  <Icon {...props}>
    <rect x="4" y="5" width="16" height="14" rx="2" />
    <path d="M7.5 12h9M9.5 10l-2 2 2 2M14.5 10l2 2-2 2" />
  </Icon>
);

export const FitPageIcon = (props: IconProps) => (
  <Icon {...props}>
    <rect x="6" y="3.5" width="12" height="17" rx="2" />
    <path d="M9.5 8.5h5M9.5 12h5M9.5 15.5h3" />
  </Icon>
);

export const BookmarkIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M7 4.5h10a1 1 0 0 1 1 1V20l-6-4-6 4V5.500a1 1 0 0 1 1-1Z" />
  </Icon>
);

export const BookmarkPlusIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M7 4.5h10a1 1 0 0 1 1 1V20l-6-4-6 4V5.500a1 1 0 0 1 1-1Z" />
    <path d="M12 8v5M9.500 10.500h5" />
  </Icon>
);

/** A magnifying glass: Search in the reader's toolbar. */
export const SearchIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="10.500" cy="10.500" r="5.500" />
    <path d="m14.500 14.500 5 5" />
  </Icon>
);

/** A page with a pencil line: the Notes panel (highlights and notes). */
export const NotesIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 4.5h9l3 3V19.500H6Z" />
    <path d="M9 11h6M9 14.500h6M9 8h3" />
  </Icon>
);

/** Three lines: opens the library's navigation drawer. */
export const MenuIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4.500 7h15M4.500 12h15M4.500 17h15" />
  </Icon>
);

/** Four squares: the grid layout of the shelf. */
export const GridIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M5 5h5.500v5.500H5ZM13.500 5H19v5.500h-5.500ZM5 13.500h5.500V19H5ZM13.500 13.500H19V19h-5.500Z" />
  </Icon>
);

/** A star: Favorites. */
export const StarIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m12 4.500 2.300 4.700 5.200.7-3.800 3.600.9 5.100L12 16.100l-4.600 2.500.9-5.100L4.500 9.900l5.200-.7Z" />
  </Icon>
);

/** A folder: a collection. */
export const FolderIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4.500 7.500v10h15v-8.500h-7.500l-1.800-2H4.500Z" />
  </Icon>
);

/** A circled "i": a book's details. */
export const InfoIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 11v5M12 8h.01" />
  </Icon>
);

/** Three dots: more actions for a book. */
export const MoreIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth="3" />
  </Icon>
);
