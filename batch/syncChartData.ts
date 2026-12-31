import cron from 'node-cron';
import * as msal from '@azure/msal-node';
import { execute, executeTransaction } from '../utils/db';
import logger from '../utils/logger';
import { refreshAllPhotos } from '../utils/photoCache';
import { preloadUserUuids } from '../utils/userIdCache';
import {
    COUNT_SOURCE_USERS, COUNT_SOURCE_GROUPS,
    DELETE_CHART_GROUPS, INSERT_CHART_GROUPS,
    DELETE_CHART_USERS, INSERT_CHART_USERS
} from '../queries/batchSync';

// 원본 테이블 → _CHART 테이블로 데이터 복사 (일일 배치)
// 원본 데이터에 문제가 생겨도 _CHART 테이블에는 마지막 정상 데이터가 유지됨
const syncChartTables = async () => {
    const batchId = `batch-${Date.now().toString(36)}`;
    logger.batch(`[${batchId}] ===== 일일 배치 시작: 원본 → _CHART 테이블 동기화 =====`);

    try {
        // 1. 원본 테이블 건수 확인 (0건이면 스킵 — 빈 데이터로 덮어쓰기 방지)
        const userCount = await execute(COUNT_SOURCE_USERS, [], {}, batchId);
        const groupCount = await execute(COUNT_SOURCE_GROUPS, [], {}, batchId);

        const userCnt = (userCount.rows as any[])[0]?.cnt || 0;
        const groupCnt = (groupCount.rows as any[])[0]?.cnt || 0;

        logger.batch(`[${batchId}] 원본 건수 확인 — USER: ${userCnt}건, GROUPS: ${groupCnt}건`);

        if (userCnt === 0 || groupCnt === 0) {
            logger.batch(`[${batchId}] 원본 테이블이 비어있어 배치를 스킵합니다. 기존 _CHART 데이터를 유지합니다.`);
            return;
        }

        // 2. 하나의 트랜잭션으로 DELETE → INSERT 실행
        //    중간에 실패하면 전체 롤백 → 기존 _CHART 데이터 보존
        await executeTransaction([
            DELETE_CHART_GROUPS,
            INSERT_CHART_GROUPS,
            DELETE_CHART_USERS,
            INSERT_CHART_USERS,
        ], batchId);

        logger.batch(`[${batchId}] ===== 일일 배치 완료: USER ${userCnt}건, GROUPS ${groupCnt}건 동기화 =====`);

    } catch (err) {
        logger.batchError(`[${batchId}] 일일 배치 실패: ${err}`);
    }
};

// ── 배치 보류 (.env의 BATCH_RESUME_DATE) ─────────────────────────
// .env에 BATCH_RESUME_DATE=YYYY-MM-DD 가 있으면, 그 날짜 전날까지 01:00 HR 동기화를 건너뛴다.
// 그 날짜 당일 01:00 배치부터 다시 돈다. (예: 2027-01-04 → 1/1~1/3 건너뜀, 1/4 01:00 실행)
// 값이 없거나 형식이 다르면 평소대로 매일 실행한다. 지난 날짜가 남아 있어도 영향 없다.
// 수동 실행(/api/batch/sync)과 01:30 사진 갱신은 이 설정과 무관하게 동작한다.
const getResumeDate = (): string | null => {
    const value = (process.env.BATCH_RESUME_DATE || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
};

// 오늘 날짜 (한국 시간, YYYY-MM-DD)
const getTodayKST = (): string => {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const pick = (type: string) => parts.find(p => p.type === type)?.value || '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
};

const isBatchOnHold = (): boolean => {
    const resumeDate = getResumeDate();
    return resumeDate !== null && getTodayKST() < resumeDate;
};

// 일일 스케줄러 등록 (HR 동기화 + 사진 갱신)
export const startBatchScheduler = (cca: msal.ConfidentialClientApplication) => {
    // 매일 01:00 — HR 데이터 동기화 (보류 기간이면 건너뜀)
    cron.schedule('0 1 * * *', () => {
        if (isBatchOnHold()) {
            logger.batch(`[배치 보류] ${getResumeDate()} 전이라 HR 동기화를 건너뜁니다. (.env BATCH_RESUME_DATE)`);
            return;
        }
        syncChartTables();
    });
    logger.batch('일일 배치 스케줄러 등록 완료 (매일 01:00 KST)');
    if (isBatchOnHold()) {
        logger.batch(`[배치 보류] 설정 확인: ${getResumeDate()} 01:00 배치부터 HR 동기화를 다시 실행합니다. 그 전까지는 건너뜁니다.`);
    } else if ((process.env.BATCH_RESUME_DATE || '').trim() && getResumeDate() === null) {
        // 오타로 보류가 안 걸린 것을 재시작 직후 로그에서 바로 알 수 있게 한다
        logger.batch(`[배치 보류] BATCH_RESUME_DATE 값(${process.env.BATCH_RESUME_DATE}) 형식이 YYYY-MM-DD가 아니라 무시합니다. 배치는 평소대로 실행됩니다.`);
    }

    // 매일 01:30 — 프로필 사진 갱신 (HR 배치 후)
    // 1) UUID 캐시 재갱신: 01:00 HR 배치로 들어온 신규 입사자 이메일 → UUID 매핑 추가
    //    (DB에 없는 이메일만 Graph 조회하므로 추가 호출은 신규 인원 수만큼만 발생)
    // 2) 전체 사진 재다운로드: 파일 유무와 무관하게 전원 갱신 (변경·삭제 반영)
    cron.schedule('30 1 * * *', () => {
        preloadUserUuids(cca)
            .then(() => refreshAllPhotos(cca))
            .catch((err: any) => logger.warn(`[Photo Refresh] 실패: ${err}`));
    });
    logger.batch('사진 갱신 스케줄러 등록 완료 (매일 01:30 KST)');
};

// 수동 실행용 (테스트 또는 긴급 동기화)
export { syncChartTables };
