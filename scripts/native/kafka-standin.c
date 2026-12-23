/* Kafka-protocol stand-in for tests: hosts librdkafka's own mock cluster (1 broker)
 * for other processes. SIGUSR1 = broker down, SIGUSR2 = broker up (messages kept). */
#include <librdkafka/rdkafka.h>
#include <librdkafka/rdkafka_mock.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static volatile sig_atomic_t want = 0, stop = 0;
static void h(int s){ if(s==SIGUSR1) want=1; else if(s==SIGUSR2) want=2; else stop=1; }
int main(int c,char**v){
  /* argv: addrfile partitions topic... */
  char e[512]; rd_kafka_conf_t*k=rd_kafka_conf_new();
  rd_kafka_t*rk=rd_kafka_new(RD_KAFKA_PRODUCER,k,e,sizeof e); if(!rk){puts(e);return 1;}
  rd_kafka_mock_cluster_t*m=rd_kafka_mock_cluster_new(rk,1); if(!m) return 2;
  for(int i=3;i<c;i++){ char*t=strdup(v[i]); char*q=strchr(t,':'); int p=atoi(v[2]); if(q){*q=0;p=atoi(q+1);} rd_kafka_mock_topic_create(m,t,p,1);}
  FILE*f=fopen(v[1],"w"); fprintf(f,"%s\n",rd_kafka_mock_cluster_bootstraps(m)); fclose(f);
  printf("up %s\n",rd_kafka_mock_cluster_bootstraps(m)); fflush(stdout);
  signal(SIGUSR1,h);signal(SIGUSR2,h);signal(SIGTERM,h);signal(SIGINT,h);
  while(!stop){ if(want==1){rd_kafka_mock_broker_set_down(m,1);puts("down");fflush(stdout);want=0;} if(want==2){rd_kafka_mock_broker_set_up(m,1);puts("up");fflush(stdout);want=0;} rd_kafka_poll(rk,0); usleep(100000);} 
  return 0; }
