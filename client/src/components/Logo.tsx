// 与标签栏和安装包共用 Airhand 图标。
export function Logo({ size = 28 }: { size?: number }) {
  return <img className="logo" src={`${import.meta.env.BASE_URL}icon.svg`} width={size} height={size} alt="" draggable={false} />;
}
