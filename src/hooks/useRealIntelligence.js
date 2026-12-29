import { useRepositoryContext } from '../context/RepositoryContext';

export const useRealIntelligence = () => {
  const {
    currentRepo,
    isScanning,
    scanProgress,
    currentStageText,
    scanError,
    refreshActiveRepo,
    selectRepository: contextSelectRepository,
  } = useRepositoryContext();

  const stageNumber = Math.max(1, Math.min(9, Math.ceil((scanProgress / 100) * 9)));

  return {
    activeRepo: currentRepo,
    isLoading: isScanning,
    error: scanError,
    progress: {
      percentage: scanProgress,
      stageNumber,
      stageName: currentStageText,
      isIngesting: isScanning,
      error: scanError,
    },
    fetchActiveRepo: refreshActiveRepo,
    selectRepository: contextSelectRepository,
  };
};
