import type { ComponentProps } from "react";
import {
  AlertCircle as AlertCircleGlyph,
  AlertTriangle as AlertTriangleGlyph,
  Archive as ArchiveGlyph,
  ArrowDown as ArrowDownGlyph,
  ArrowLeft as ArrowLeftGlyph,
  ArrowUp as ArrowUpGlyph,
  ArrowUpRight as ArrowUpRightGlyph,
  Bell as BellGlyph,
  BookOpen as BookOpenGlyph,
  ChartBar as ChartBarGlyph,
  ChatRoundDots as ChatRoundDotsGlyph,
  ChatRound as ChatRoundGlyph,
  CheckCircle as CheckCircleGlyph,
  Check as CheckGlyph,
  ChevronDown as ChevronDownGlyph,
  ChevronExpandY as ChevronExpandYGlyph,
  ChevronLeft as ChevronLeftGlyph,
  ChevronRight as ChevronRightGlyph,
  Copy as CopyGlyph,
  Edit as EditGlyph,
  File as FileGlyph,
  Fingerprint as FingerprintGlyph,
  FolderMove as FolderMoveGlyph,
  Globe2 as Globe2Glyph,
  HelpCircle as HelpCircleGlyph,
  Home as HomeGlyph,
  Image as ImageGlyph,
  Incognito as IncognitoGlyph,
  InfoCircle as InfoCircleGlyph,
  Key as KeyGlyph,
  Lightbulb as LightbulbGlyph,
  ListCheck as ListCheckGlyph,
  Loader as LoaderGlyph,
  Logout as LogoutGlyph,
  Monitor as MonitorGlyph,
  Moon as MoonGlyph,
  More as MoreGlyph,
  MoreH as MoreHGlyph,
  Notebook as NotebookGlyph,
  Pause as PauseGlyph,
  PenLine as PenLineGlyph,
  Pin as PinGlyph,
  PlayCircle as PlayCircleGlyph,
  Play as PlayGlyph,
  Plus as PlusGlyph,
  Receipt as ReceiptGlyph,
  Record as RecordGlyph,
  Refresh as RefreshGlyph,
  Reply as ReplyGlyph,
  Search as SearchGlyph,
  SearchMinus as SearchMinusGlyph,
  Settings4 as Settings4Glyph,
  Sidebar as SidebarGlyph,
  Settings as SettingsGlyph,
  Sliders as SlidersGlyph,
  Stickynote as StickynoteGlyph,
  Stop as StopGlyph,
  Sun as SunGlyph,
  Tag as TagGlyph,
  TerminalSquare as TerminalSquareGlyph,
  Trash as TrashGlyph,
  Wallet as WalletGlyph,
  Xmark as XmarkGlyph,
} from "reicon-react";
import { cn } from "./lib/utils";

// DESIGN.md: an 18px glyph with a 1.5px line, centred in a transparent 24px box.
const GLYPH_PX = 18;
// Reicon's stroke width is in 24px-grid units and scales with the glyph: 2 renders 1.5px at 18px.
const STROKE_ON_GRID = 2;

type Glyph = typeof CheckGlyph;
// `size` / `strokeWidth` are accepted and ignored: vendored beUI parts pass them; they size the box
// through `className` instead.
export type IconProps = ComponentProps<"span"> & { size?: number; strokeWidth?: number };
export type Icon = (props: IconProps) => React.JSX.Element;

const boxed = (Glyph: Glyph): Icon =>
  function BoxedIcon({ className, size: _size, strokeWidth: _strokeWidth, ...rest }: IconProps) {
    // Decorative unless the caller names it: a hidden element's label is never announced.
    const labelled = rest["aria-label"] != null;
    return (
      <span
        role={labelled ? "img" : undefined}
        aria-hidden={labelled ? undefined : true}
        // The glyph is 3/4 of the box, so a part that sizes the box smaller shrinks the glyph with it.
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center [&>svg]:size-3/4",
          className,
        )}
        {...rest}
      >
        <Glyph size={GLYPH_PX} strokeWidth={STROKE_ON_GRID} />
      </span>
    );
  };

export const AlertCircle = boxed(AlertCircleGlyph);
export const AlertTriangle = boxed(AlertTriangleGlyph);
export const Archive = boxed(ArchiveGlyph);
export const ArrowDown = boxed(ArrowDownGlyph);
export const ArrowLeft = boxed(ArrowLeftGlyph);
export const ArrowUp = boxed(ArrowUpGlyph);
export const BarChart3 = boxed(ChartBarGlyph);
export const Brain = boxed(LightbulbGlyph);
export const Bell = boxed(BellGlyph);
export const BookOpenText = boxed(BookOpenGlyph);
export const ExternalLink = boxed(ArrowUpRightGlyph);
export const Check = boxed(CheckGlyph);
export const Copy = boxed(CopyGlyph);
export const ChatDots = boxed(ChatRoundDotsGlyph);
export const ChevronDown = boxed(ChevronDownGlyph);
export const ChevronLeft = boxed(ChevronLeftGlyph);
export const ChevronRight = boxed(ChevronRightGlyph);
export const ChevronsUpDown = boxed(ChevronExpandYGlyph);
export const Circle = boxed(RecordGlyph);
export const CircleAlert = boxed(AlertCircleGlyph);
export const CircleCheck = boxed(CheckCircleGlyph);
export const CircleHelp = boxed(HelpCircleGlyph);
export const CornerDownLeft = boxed(ReplyGlyph);
export const Ellipsis = boxed(MoreHGlyph);
export const FileText = boxed(FileGlyph);
export const Fingerprint = boxed(FingerprintGlyph);
export const FolderInput = boxed(FolderMoveGlyph);
export const Globe2 = boxed(Globe2Glyph);
export const Home = boxed(HomeGlyph);
export const ImageIcon = boxed(ImageGlyph);
export const Incognito = boxed(IncognitoGlyph);
export const Info = boxed(InfoCircleGlyph);
export const Key = boxed(KeyGlyph);
export const ListChecks = boxed(ListCheckGlyph);
export const Loader2 = boxed(LoaderGlyph);
export const LoaderCircle = boxed(LoaderGlyph);
export const LogOut = boxed(LogoutGlyph);
export const MessageSquare = boxed(ChatRoundGlyph);
export const Monitor = boxed(MonitorGlyph);
export const Moon = boxed(MoonGlyph);
export const MoreVertical = boxed(MoreGlyph);
export const Notebook = boxed(NotebookGlyph);
export const Pause = boxed(PauseGlyph);
export const Pencil = boxed(EditGlyph);
export const PencilLine = boxed(PenLineGlyph);
export const Pin = boxed(PinGlyph);
export const Play = boxed(PlayGlyph);
export const PlayCircle = boxed(PlayCircleGlyph);
export const Plus = boxed(PlusGlyph);
export const Receipt = boxed(ReceiptGlyph);
export const RefreshCw = boxed(RefreshGlyph);
export const Search = boxed(SearchGlyph);
export const SearchX = boxed(SearchMinusGlyph);
export const Settings = boxed(SettingsGlyph);
export const Settings2 = boxed(SlidersGlyph);
export const PanelLeft = boxed(SidebarGlyph);
export const Square = boxed(StopGlyph);
export const SquareTerminal = boxed(TerminalSquareGlyph);
export const StickyNote = boxed(StickynoteGlyph);
export const Sun = boxed(SunGlyph);
export const Tag = boxed(TagGlyph);
export const Trash2 = boxed(TrashGlyph);
export const TriangleAlert = boxed(AlertTriangleGlyph);
export const Wallet = boxed(WalletGlyph);
export const Wrench = boxed(Settings4Glyph);
export const X = boxed(XmarkGlyph);
