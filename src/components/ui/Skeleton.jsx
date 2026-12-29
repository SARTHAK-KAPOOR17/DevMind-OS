import { clsx } from 'clsx';

export const Skeleton = ({ className, ...props }) => {
  return (
    <div
      className={clsx(
        'rounded-lg bg-void-800/80 skeleton-shimmer border border-white/5',
        className
      )}
      {...props}
    />
  );
};
